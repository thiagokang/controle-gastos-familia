// Pontuação da identificação de Empresa, compartilhada pelo eval
// (scripts/eval-empresa.ts) e pelo minerador de palavras-chave
// (scripts/mine-keywords.ts).
//
// Para cada Mês de referência X (do segundo em diante), reconstrói o
// conhecimento do motor SÓ com transações de meses anteriores e classifica
// cada transação de X, uma a uma, comparando a sugestão do motor
// (suggestCompany) com a Empresa final confirmada. Spec: página do Notion
// "Avaliação da identificação de Empresa (eval)" e docs/PRD.md.
//
// Puro: não lê nem escreve arquivos. Determinístico.

import type { CompanyKeyword } from './companyKeywordStore';
import { normalizeCompanyName } from './categorization';
import { isInternalTransferCompany, normalizeDescriptionKey, suggestCompany } from './companyNormalization';
import { isManualOnly } from './manualOnly';
import type { CompanyRules, Transaction } from './types';

export type Outcome = 'match' | 'nova' | 'naoEncontrou' | 'sugestaoErrada';

// Fora da pontuação: o motor não é consultado (extrato Nubank sem CNPJ, mesma
// regra do app), separado por Formato...
export type OutOfScope = 'foraPix' | 'foraBoleto' | 'foraDebito' | 'foraOutro';
// ...ou a transação não tem Empresa preenchida (e passou pelo motor).
export type ScoreKind = Outcome | OutOfScope | 'semEmpresa';

export interface ScoredTransaction {
  month: string;
  transaction: Transaction;
  kind: ScoreKind;
  // Só preenchidos quando o motor foi consultado.
  predicted: string;
  suggestionSource: string;
  // Só em kind "nova": o motor (palavra-chave) já sugeriu exatamente o nome
  // final, mesmo a Empresa não existindo antes.
  suggestedCorrectly: boolean;
}

// Fonte reconstruída a partir de institution + format (o JSON não guarda o
// id da fonte). Extrato Nubank = Nubank com formato diferente de cartão.
export function sourceLabel(t: Transaction): string {
  const isCredit = t.format === 'Cartão de crédito';
  if (t.institution === 'Nubank') return isCredit ? 'Nubank crédito' : 'Nubank extrato';
  if (t.institution === 'C6') return isCredit ? 'C6 crédito' : 'C6 (outro)';
  return `${t.institution} ${t.format}`;
}

// Mesma regra de app/actions.ts (helper compartilhado em lib/manualOnly.ts).
export function isManualOnlyTx(t: Transaction): boolean {
  return isManualOnly({
    isNubankExtrato: sourceLabel(t) === 'Nubank extrato',
    format: t.format,
    description: t.description,
  });
}

// Ordem determinística: mês, data, id. Dentro de um mesmo mês a última
// linha vence ao montar o conhecimento (mesma ideia de "última correção
// do usuário sobrescreve a regra").
export function sortForScoring(transactions: Transaction[]): Transaction[] {
  return [...transactions]
    .filter((t) => t.referenceMonth)
    .sort(
      (a, b) =>
        a.referenceMonth!.localeCompare(b.referenceMonth!) ||
        a.date.localeCompare(b.date) ||
        a.id.localeCompare(b.id)
    );
}

// Devolve o resultado POR TRANSAÇÃO dos meses pontuados (do segundo em
// diante), na ordem de sortForScoring, e a lista de todos os meses (o
// primeiro só serve de base de conhecimento).
export function scoreTransactions(
  transactions: Transaction[],
  keywords: CompanyKeyword[]
): { months: string[]; items: ScoredTransaction[] } {
  const sorted = sortForScoring(transactions);
  const months = [...new Set(sorted.map((t) => t.referenceMonth!))];
  const items: ScoredTransaction[] = [];

  for (let i = 1; i < months.length; i++) {
    const month = months[i];

    // Conhecimento: só meses anteriores; Pix PF e linhas sem Empresa nunca
    // geram regra (igual ao app).
    const rules: CompanyRules = {};
    const existing = new Set<string>();
    for (const t of sorted) {
      if (t.referenceMonth! >= month) break;
      // "Transferência interna" também nunca vira regra Descrição -> Empresa.
      if (isManualOnlyTx(t) || !t.company.trim() || isInternalTransferCompany(t.company)) continue;
      rules[normalizeDescriptionKey(t.description)] = t.company;
      existing.add(normalizeCompanyName(t.company));
    }

    for (const t of sorted.filter((x) => x.referenceMonth === month)) {
      const base = { month, transaction: t, predicted: '', suggestionSource: '', suggestedCorrectly: false };

      if (isManualOnlyTx(t)) {
        const kind: OutOfScope =
          t.format === 'pix' ? 'foraPix'
          : t.format === 'boleto' ? 'foraBoleto'
          : t.format === 'cartão de débito' ? 'foraDebito'
          : 'foraOutro';
        items.push({ ...base, kind });
        continue;
      }
      if (!t.company.trim()) {
        items.push({ ...base, kind: 'semEmpresa' });
        continue;
      }

      const { company: predicted, source } = suggestCompany(t.description, rules, keywords);
      const finalKey = normalizeCompanyName(t.company);
      const predictedKey = normalizeCompanyName(predicted);
      const finalExisted = existing.has(finalKey);

      let kind: Outcome;
      let suggestedCorrectly = false;
      if (predictedKey === '') {
        kind = finalExisted ? 'naoEncontrou' : 'nova';
      } else if (predictedKey === finalKey) {
        kind = finalExisted ? 'match' : 'nova';
        suggestedCorrectly = !finalExisted;
      } else {
        // Qualquer sugestão diferente da Empresa final é errada, exista
        // a sugerida antes ou não (ex: "Acme" para "Acme Store").
        kind = 'sugestaoErrada';
      }
      items.push({ ...base, kind, predicted, suggestionSource: source, suggestedCorrectly });
    }
  }

  return { months, items };
}
