// ============================================================================
// MINERADOR DE CANDIDATAS A PALAVRA-CHAVE DE EMPRESA — `npm run keywords:mine`
// ============================================================================
//
// Refaz a pontuação do eval mês a mês (lib/empresaScoring.ts) e junta os
// casos ❓ (naoEncontrou) e 🆕 (nova, exceto quando a palavra-chave já sugeriu
// o nome certo) por Empresa final. Para cada Empresa com 2+ casos, procura um
// texto (1 a 3 palavras seguidas da descrição) que apareça em 2+ desses casos
// e propõe como palavra-chave do tipo "marca". Spec: página do Notion
// "Revisão de palavras-chave de Empresa" (Feature 4) e docs/PRD.md.
//
// Ficam de fora: Pix entre pessoas e tudo que o eval deixa fora do escopo,
// transações sem Empresa e transações que batem com palavra-chave
// Intermediário ativa.
//
// SOMENTE LEITURA nos dados: lê data/transactions.json direto com fs (não
// importa lib/storage.ts, que cria arquivos ausentes), data/company-keywords.json
// (loader do app) e data/company-keywords-rejected.json (opcional). Só escreve
// em data/keyword-candidates/. Determinístico: mesmos dados -> mesmo resultado.

import { promises as fs } from 'fs';
import path from 'path';
import { normalizeCompanyName } from '../lib/categorization';
import { loadCompanyKeywords, type CompanyKeyword, type CompanyKeywordMatch } from '../lib/companyKeywordStore';
import { matchesKeyword, normalizeDescriptionKey } from '../lib/companyNormalization';
import { isManualOnlyTx, scoreTransactions, sortForScoring } from '../lib/empresaScoring';
import type { Transaction } from '../lib/types';

interface RejectedKeyword {
  keyword: string;
  company: string;
  match: CompanyKeywordMatch;
}

interface RiskExample {
  description: string;
  company: string;
}

interface Candidate {
  keyword: string;
  company: string;
  type: 'marca';
  match: 'palavra' | 'contem';
  ganho: { naoEncontrou: number; nova: number };
  risco: { transacoes: number; exemplos: RiskExample[] };
  // Palavras-chave ativas que já pegam transações que esta candidata também pega.
  avisoPalavraAtiva: { keyword: string; type: string; transacoes: number }[];
  status: 'pendente';
}

interface WithoutCandidate {
  company: string;
  casos: number;
  descricoes: string[];
}

// Palavras genéricas: podem aparecer dentro de um texto de 2 ou 3 palavras,
// mas um texto nunca é formado só por elas. Comparadas sem acento.
const GENERIC_WORDS = new Set([
  'PIX', 'TRANSFERENCIA', 'ENVIADA', 'RECEBIDA', 'PELO', 'PAGAMENTO', 'BOLETO',
  'EFETUADO', 'SALDO', 'COMPARTILHADO', 'DE', 'DO', 'DA', 'MERCADO',
  'LTDA', 'SA', 'ME', 'EIRELI', 'BCO', 'AGENCIA', 'CONTA',
]);

const MAX_WORDS = 3;
const MAX_SHORT_WORD = 4; // até 4 letras => "palavra"
const MIN_SINGLE_WORD = 3; // proteção: palavra única com 1-2 letras não é proposta
const MAX_EXAMPLES = 3;

function fold(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '');
}

function tokenize(normalizedDescription: string): string[] {
  return normalizedDescription.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function isAllNumbers(tokens: string[]): boolean {
  return tokens.every((token) => /^\p{N}+$/u.test(token));
}

function isAllowedText(tokens: string[]): boolean {
  if (isAllNumbers(tokens)) return false;
  // Pelo menos uma palavra que não seja genérica nem número.
  if (!tokens.some((t) => !GENERIC_WORDS.has(fold(t)) && !/^\p{N}+$/u.test(t))) return false;
  // Não pode começar nem terminar com palavra genérica (pode conter uma no meio).
  if (GENERIC_WORDS.has(fold(tokens[0])) || GENERIC_WORDS.has(fold(tokens[tokens.length - 1]))) return false;
  if (tokens.length === 1 && tokens[0].length < MIN_SINGLE_WORD) return false;
  return true;
}

function matchMode(text: string): 'palavra' | 'contem' {
  return text.replace(/\s+/g, '').length <= MAX_SHORT_WORD ? 'palavra' : 'contem';
}

function asRule(text: string, company: string): CompanyKeyword {
  return { keyword: text, type: 'marca', company, match: matchMode(text) };
}

async function loadRejected(): Promise<RejectedKeyword[]> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(process.cwd(), 'data', 'company-keywords-rejected.json'), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const data: unknown = JSON.parse(raw);
  if (!Array.isArray(data)) throw new Error('data/company-keywords-rejected.json: o conteúdo deve ser uma lista');
  data.forEach((entry, index) => {
    const e = entry as Partial<RejectedKeyword> | null;
    if (!e || typeof e.keyword !== 'string' || typeof e.company !== 'string' || typeof e.match !== 'string') {
      throw new Error(`data/company-keywords-rejected.json: entrada ${index + 1} deve ter keyword, company e match`);
    }
  });
  return data as RejectedKeyword[];
}

async function main() {
  const transactions = JSON.parse(
    await fs.readFile(path.join(process.cwd(), 'data', 'transactions.json'), 'utf-8')
  ) as Transaction[];
  const keywords = await loadCompanyKeywords();
  const rejected = await loadRejected();

  const intermediaries = keywords.filter((k) => k.type === 'intermediario');
  const brands = keywords.filter((k) => k.type === 'marca');
  const knownTexts = new Set(
    [...keywords.map((k) => k.keyword), ...rejected.map((r) => r.keyword)].map((k) => normalizeDescriptionKey(k))
  );

  // ---- Casos-alvo ----
  const { months, items } = scoreTransactions(transactions, keywords);
  const targetsByCompany = new Map<string, { company: string; descriptions: string[]; kinds: ('naoEncontrou' | 'nova')[] }>();
  let totalNao = 0;
  let totalNova = 0;
  for (const item of items) {
    const isTarget = item.kind === 'naoEncontrou' || (item.kind === 'nova' && !item.suggestedCorrectly);
    if (!isTarget) continue;
    const normalized = normalizeDescriptionKey(item.transaction.description);
    if (intermediaries.some((rule) => matchesKeyword(normalized, rule))) continue;

    const key = normalizeCompanyName(item.transaction.company);
    const group = targetsByCompany.get(key) ?? { company: item.transaction.company.trim(), descriptions: [], kinds: [] };
    group.descriptions.push(normalized);
    group.kinds.push(item.kind as 'naoEncontrou' | 'nova');
    targetsByCompany.set(key, group);
    if (item.kind === 'naoEncontrou') totalNao++;
    else totalNova++;
  }

  // Todo o histórico pontuável (inclui o primeiro mês), para medir o risco.
  const scorable = sortForScoring(transactions)
    .filter((t) => !isManualOnlyTx(t) && t.company.trim() !== '')
    .map((t) => ({
      description: t.description,
      normalized: normalizeDescriptionKey(t.description),
      companyKey: normalizeCompanyName(t.company),
      company: t.company.trim(),
    }));

  // ---- Candidatas ----
  const candidates: Candidate[] = [];
  const without: WithoutCandidate[] = [];
  let companiesWithCases = 0;

  for (const [companyKey, group] of [...targetsByCompany.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (group.descriptions.length < 2) continue;
    companiesWithCases++;

    // Textos possíveis: 1 a 3 palavras seguidas de cada descrição do grupo.
    const texts = new Set<string>();
    for (const description of group.descriptions) {
      const tokens = tokenize(description);
      for (let n = 1; n <= MAX_WORDS; n++) {
        for (let i = 0; i + n <= tokens.length; i++) {
          const slice = tokens.slice(i, i + n);
          if (!isAllowedText(slice)) continue;
          const text = slice.join(' ');
          if (knownTexts.has(normalizeDescriptionKey(text))) continue;
          texts.add(text);
        }
      }
    }

    // Melhor texto: cobre mais casos; no empate, o de menor risco de falso
    // positivo; depois o mais longo; depois alfabético.
    const options: { text: string; covered: number[] }[] = [];
    for (const text of [...texts].sort()) {
      const rule = asRule(text, group.company);
      const covered = group.descriptions.flatMap((d, i) => (matchesKeyword(d, rule) ? [i] : []));
      if (covered.length >= 2) options.push({ text, covered });
    }
    const maxCovered = Math.max(0, ...options.map((o) => o.covered.length));
    const falsePositives = (text: string) => {
      const rule = asRule(text, group.company);
      return scorable.filter((t) => t.companyKey !== companyKey && matchesKeyword(t.normalized, rule)).length;
    };
    const tied = options
      .filter((o) => o.covered.length === maxCovered)
      .map((o) => ({ ...o, risk: falsePositives(o.text) }))
      .sort((a, b) => a.risk - b.risk || b.text.length - a.text.length || a.text.localeCompare(b.text));
    const best = tied[0] ?? null;

    if (!best) {
      without.push({
        company: group.company,
        casos: group.descriptions.length,
        descricoes: group.descriptions.slice(0, MAX_EXAMPLES),
      });
      continue;
    }

    const rule = asRule(best.text, group.company);
    const hits = scorable.filter((t) => matchesKeyword(t.normalized, rule));
    const wrong = hits.filter((t) => t.companyKey !== companyKey);
    const seen = new Set<string>();
    const examples: RiskExample[] = [];
    for (const t of wrong) {
      const id = `${t.description}|${t.company}`;
      if (seen.has(id) || examples.length >= MAX_EXAMPLES) continue;
      seen.add(id);
      examples.push({ description: t.description, company: t.company });
    }

    const warnings = brands
      .map((active) => ({
        keyword: active.keyword.trim(),
        type: active.type,
        transacoes: hits.filter((t) => matchesKeyword(t.normalized, active)).length,
      }))
      .filter((w) => w.transacoes > 0);

    candidates.push({
      keyword: best.text,
      company: group.company,
      type: 'marca',
      match: rule.match as 'palavra' | 'contem',
      ganho: {
        naoEncontrou: best.covered.filter((i) => group.kinds[i] === 'naoEncontrou').length,
        nova: best.covered.filter((i) => group.kinds[i] === 'nova').length,
      },
      risco: { transacoes: wrong.length, exemplos: examples },
      avisoPalavraAtiva: warnings,
      status: 'pendente',
    });
  }

  const gain = (c: Candidate) => c.ganho.naoEncontrou + c.ganho.nova;
  candidates.sort((a, b) => gain(b) - gain(a) || a.keyword.localeCompare(b.keyword) || a.company.localeCompare(b.company));
  without.sort((a, b) => b.casos - a.casos || a.company.localeCompare(b.company));

  // ---- Salvar ----
  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outDir = path.join(process.cwd(), 'data', 'keyword-candidates');
  await fs.mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, `candidatas-${stamp}.json`);
  await fs.writeFile(
    outFile,
    JSON.stringify(
      {
        runAt: now.toISOString(),
        totais: {
          transacoesLidas: transactions.length,
          mesesPontuados: months.length - 1,
          pontuadas: items.filter((i) => ['match', 'nova', 'naoEncontrou', 'sugestaoErrada'].includes(i.kind)).length,
          casosAlvo: totalNao + totalNova,
          naoEncontrou: totalNao,
          nova: totalNova,
          empresasComCasos: companiesWithCases,
          palavrasChaveAtivas: keywords.length,
          palavrasChaveRejeitadas: rejected.length,
        },
        candidatas: candidates,
        semCandidata: without,
      },
      null,
      2
    ),
    { encoding: 'utf-8', flag: 'wx' }
  );

  console.log(
    `\nCandidatas: ${candidates.length} (${candidates.filter((c) => c.risco.transacoes > 0).length} com risco > 0)` +
      `\nSem candidata: ${without.length}` +
      `\nResultado salvo em ${path.relative(process.cwd(), outFile)}\n`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
