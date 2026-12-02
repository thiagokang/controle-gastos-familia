// ============================================================================
// EVAL DA IDENTIFICAÇÃO DE EMPRESA — `npm run eval:empresa`
// ============================================================================
//
// Mede quanto o motor de normalização de Empresa (lib/companyNormalization.ts,
// suggestCompany) acerta ao importar um mês novo. Spec: página do Notion
// "Avaliação da identificação de Empresa (eval)" e docs/PRD.md.
//
// Para cada Mês de referência X (do segundo em diante), reconstrói o
// conhecimento do motor SÓ com transações de meses anteriores (descrição
// bruta -> Empresa final) e compara a sugestão do motor com a Empresa final
// confirmada (o gabarito).
//
// SOMENTE LEITURA: lê data/transactions.json direto com fs (não importa
// lib/storage.ts, que cria arquivos ausentes) e só escreve em data/evals/.
// Determinístico: mesmos dados -> mesmo resultado.
//
// A lista de palavras-chave vem de data/company-keywords.json, pelo mesmo
// loader do app. Ao final da tabela, compara as métricas com a última
// execução salva em data/evals/.
//
// Limitação conhecida: a Empresa final já inclui correções feitas depois do
// mês X, então o resultado é um pouco otimista ("e se eu já tivesse a
// nomenclatura atual naquele mês").

import { promises as fs } from 'fs';
import path from 'path';
import { loadCompanyKeywords } from '../lib/companyKeywordStore';
import { scoreTransactions, sourceLabel, type Outcome } from '../lib/empresaScoring';
import type { Transaction } from '../lib/types';

interface ErrorEntry {
  month: string;
  outcome: 'naoEncontrou' | 'sugestaoErrada';
  description: string;
  predicted: string;
  expected: string;
  suggestionSource: string;
}

interface MonthResult {
  month: string;
  scored: number;
  match: number;
  nova: number;
  naoEncontrou: number;
  sugestaoErrada: number;
  // Subconjunto de "nova": o motor (palavra-chave) já sugeriu exatamente o
  // nome final, mesmo a Empresa não existindo antes.
  novaSuggestedCorrectly: number;
  // Fora da pontuação: o motor não é consultado (extrato Nubank sem CNPJ,
  // mesma regra do app), separado por Formato...
  outPix: number;
  outBoleto: number;
  outDebito: number;
  outOutro: number;
  // ...ou a transação não tem Empresa preenchida (e passou pelo motor).
  emptyCompany: number;
}

function pct(n: number, total: number): string {
  return total === 0 ? '   -  ' : `${((n / total) * 100).toFixed(1).padStart(5)}%`;
}

function pad(s: string | number, n: number): string {
  return String(s).padStart(n);
}

const METRICS = [
  ['match', '✅ Match'],
  ['nova', '🆕 Nova'],
  ['naoEncontrou', '❓ Não achou'],
  ['sugestaoErrada', '⚠️ Errada'],
] as const;

// Diferença de cada métrica do total, em pontos percentuais, contra a última
// execução salva. Precisa rodar antes de salvar a execução atual. O nome do
// arquivo tem a data, então a ordem alfabética é a cronológica.
async function printComparison(outDir: string, total: MonthResult) {
  const files = await fs.readdir(outDir).catch(() => [] as string[]);
  const latest = files.filter((f) => /^empresa-.*\.json$/.test(f)).sort().at(-1);
  if (!latest) {
    console.log('\nSem execução anterior salva para comparar.');
    return;
  }

  let previous: MonthResult;
  try {
    previous = (JSON.parse(await fs.readFile(path.join(outDir, latest), 'utf-8')) as { total: MonthResult }).total;
    if (![previous.scored, ...METRICS.map(([k]) => previous[k])].every(Number.isFinite)) throw new Error();
  } catch {
    console.log(`\nNão foi possível comparar: ${latest} está ilegível.`);
    return;
  }

  const share = (r: MonthResult, k: (typeof METRICS)[number][0]) => (r.scored ? (r[k] / r.scored) * 100 : 0);
  console.log(`\nComparação com a execução anterior (${latest})`);
  console.log(`  Pontuadas: ${previous.scored} -> ${total.scored}`);
  for (const [key, label] of METRICS) {
    const diff = Number((share(total, key) - share(previous, key)).toFixed(1));
    console.log(
      `  ${label.padEnd(13)} ${pct(previous[key], previous.scored)} -> ${pct(total[key], total.scored)}  ` +
        `(${diff > 0 ? '+' : ''}${diff.toFixed(1)} p.p.)`
    );
  }
}

async function main() {
  const file = path.join(process.cwd(), 'data', 'transactions.json');
  const transactions = JSON.parse(await fs.readFile(file, 'utf-8')) as Transaction[];

  const { months, items } = scoreTransactions(transactions, await loadCompanyKeywords());

  const results: MonthResult[] = [];
  const errors: ErrorEntry[] = [];
  const emptyList: { month: string; description: string; source: string }[] = [];

  for (const month of months.slice(1)) {
    const r: MonthResult = {
      month, scored: 0, match: 0, nova: 0, naoEncontrou: 0, sugestaoErrada: 0, novaSuggestedCorrectly: 0,
      outPix: 0, outBoleto: 0, outDebito: 0, outOutro: 0, emptyCompany: 0,
    };

    for (const item of items.filter((x) => x.month === month)) {
      const t = item.transaction;
      if (item.kind === 'foraPix') r.outPix++;
      else if (item.kind === 'foraBoleto') r.outBoleto++;
      else if (item.kind === 'foraDebito') r.outDebito++;
      else if (item.kind === 'foraOutro') r.outOutro++;
      else if (item.kind === 'semEmpresa') {
        r.emptyCompany++;
        emptyList.push({ month, description: t.description, source: sourceLabel(t) });
      } else {
        const outcome: Outcome = item.kind;
        r.scored++;
        r[outcome]++;
        if (item.suggestedCorrectly) r.novaSuggestedCorrectly++;
        if (outcome === 'naoEncontrou' || outcome === 'sugestaoErrada') {
          errors.push({
            month, outcome, description: t.description, predicted: item.predicted,
            expected: t.company, suggestionSource: item.suggestionSource,
          });
        }
      }
    }
    results.push(r);
  }

  const sum = (k: keyof MonthResult) => results.reduce((a, r) => a + (r[k] as number), 0);
  const total: MonthResult = {
    month: 'TOTAL', scored: sum('scored'), match: sum('match'), nova: sum('nova'),
    naoEncontrou: sum('naoEncontrou'), sugestaoErrada: sum('sugestaoErrada'),
    novaSuggestedCorrectly: sum('novaSuggestedCorrectly'),
    outPix: sum('outPix'), outBoleto: sum('outBoleto'), outDebito: sum('outDebito'),
    outOutro: sum('outOutro'), emptyCompany: sum('emptyCompany'),
  };

  // ---- Terminal ----
  console.log(`\nEval de Empresa — base de conhecimento: meses anteriores (${months[0]} só serve de base)\n`);
  console.log('Mês      Pontuadas  ✅ Match    🆕 Nova     ❓ Não achou  ⚠️ Errada   | fora: Pix  Boleto  Débito  Outro | sem Empresa');
  for (const r of [...results, total]) {
    console.log(
      `${r.month.padEnd(8)} ${pad(r.scored, 8)}  ` +
        `${pct(r.match, r.scored)}  ${pct(r.nova, r.scored)}  ${pct(r.naoEncontrou, r.scored)}    ${pct(r.sugestaoErrada, r.scored)}     ` +
        `| ${pad(r.outPix, 9)} ${pad(r.outBoleto, 7)} ${pad(r.outDebito, 7)} ${pad(r.outOutro, 6)} | ${pad(r.emptyCompany, 7)}`
    );
  }
  console.log(`\n(Nova correta inclui ${total.novaSuggestedCorrectly} caso(s) em que a palavra-chave já sugeriu o nome final, mesmo a Empresa sendo nova.)`);

  const outDir = path.join(process.cwd(), 'data', 'evals');
  await printComparison(outDir, total);

  for (const [label, kind] of [['⚠️ Sugestões erradas', 'sugestaoErrada'], ['❓ Não encontrou', 'naoEncontrou']] as const) {
    const list = errors.filter((e) => e.outcome === kind);
    console.log(`\n${label} (${list.length})`);
    for (const e of list) {
      console.log(`  [${e.month}] ${e.description}\n      previsto: ${e.predicted || '(vazio)'}  [${e.suggestionSource}]\n      esperado: ${e.expected}`);
    }
  }

  console.log(`\nSem Empresa preenchida — fora da pontuação (${emptyList.length})`);
  for (const e of emptyList) console.log(`  [${e.month}] ${e.source} — ${e.description}`);

  // ---- Salvar ----
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  await fs.mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, `empresa-${stamp}.json`);
  await fs.writeFile(
    outFile,
    JSON.stringify({ runAt: now.toISOString(), months: results, total, errors, emptyCompany: emptyList }, null, 2),
    { encoding: 'utf-8', flag: 'wx' }
  );
  console.log(`\nResultado salvo em ${path.relative(process.cwd(), outFile)}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
