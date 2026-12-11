// ============================================================================
// NORMALIZAÇÃO DE EMPRESA: sugestão + aprendizado retroativo, espelhando
// exatamente a lógica de Categoria em lib/categorization.ts — só que um
// passo antes na cadeia (Descrição bruta -> Empresa -> Categoria).
// ============================================================================
//
// Por quê: a mesma empresa real pode aparecer com descrições brutas
// diferentes na fatura (ex: "Acme 1 Cartao 123" e "Acme 2 Cartoes 456" são
// ambas a empresa "Acme"). Se usássemos a descrição bruta direto
// como empresa, a mesma empresa apareceria duplicada com nomes diferentes,
// e a categorização (que depende da empresa) ficaria inconsistente.
//
// Prioridade da sugestão:
//   1. "Aprendida": essa descrição bruta já apareceu antes e o usuário
//      definiu manualmente qual é a empresa -> reaproveita.
//   2. "Intermediário": a descrição indica cobrança via app -> para aqui, sem
//      sugestão (nenhuma marca pode transformá-la no nome do app).
//   3. "Palavra-chave": a descrição bate com uma palavra-chave do tipo marca.
//   4. "Sem sugestão": deixa em branco para o usuário decidir.
//
// A lista de palavras-chave é privada e carregada por
// lib/companyKeywordStore.ts.

import type { CompanyKeyword } from './companyKeywordStore';
import type { CompanyRules, SuggestionSource, Transaction } from './types';

// Normaliza a descrição bruta para usar como chave de comparação/armazenamento,
// do mesmo jeito que normalizeCompanyName faz para nomes de empresa.
export function normalizeDescriptionKey(description: string): string {
  return description.trim().toUpperCase().replace(/\s+/g, ' ');
}

// Mesma normalização da descrição, mas sem aparar as pontas: um espaço no
// fim da palavra-chave é intencional (ex: "ACME " não casa com "ACMEX").
function normalizeKeyword(keyword: string): string {
  return keyword.toUpperCase().replace(/\s+/g, ' ');
}

export function matchesKeyword(normalizedDescription: string, rule: CompanyKeyword): boolean {
  const excluded = rule.exclusions?.some((text) => normalizedDescription.includes(normalizeKeyword(text)));
  if (excluded) return false;

  const keyword = normalizeKeyword(rule.keyword);
  if (rule.match === 'inicio') return normalizedDescription.startsWith(keyword);
  if (rule.match === 'contem') return normalizedDescription.includes(keyword);

  // "palavra": sem letra ou número colado antes ou depois.
  const escaped = keyword.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(normalizedDescription);
}

// Dada uma descrição bruta e as regras já aprendidas, decide qual empresa
// sugerir e de onde essa sugestão veio (mostrado na tela de revisão).
// A Empresa "Transferência interna" nunca vem sugerida pela Descrição: o
// usuário sempre a escolhe manualmente, transação a transação (ver docs/PRD.md,
// "Regra de categorização: Transferência interna"). Por isso ela nunca vira
// regra aprendida Descrição -> Empresa nem é aplicada retroativamente por
// descrição. A associação Empresa -> Categoria dela funciona normalmente.
export const INTERNAL_TRANSFER_COMPANY = 'Transferência interna';

export function isInternalTransferCompany(company: string): boolean {
  return company.trim().toUpperCase().replace(/\s+/g, ' ') === INTERNAL_TRANSFER_COMPANY.toUpperCase();
}

export function suggestCompany(
  description: string,
  learnedRules: CompanyRules,
  keywords: CompanyKeyword[]
): { company: string; source: SuggestionSource } {
  const normalizedDescription = normalizeDescriptionKey(description);

  // Prioridade 1: empresa já aprendida para essa descrição bruta.
  const learnedCompany = learnedRules[normalizedDescription];
  if (learnedCompany && !isInternalTransferCompany(learnedCompany)) {
    return { company: learnedCompany, source: 'aprendida' };
  }

  // Prioridade 2: cobrança via intermediário não recebe sugestão.
  const matches = keywords.filter((rule) => matchesKeyword(normalizedDescription, rule));
  if (matches.some((rule) => rule.type === 'intermediario')) {
    return { company: '', source: 'sem-sugestao' };
  }

  // Prioridade 3: a primeira marca da lista que bater.
  const brand = matches.find((rule) => rule.type === 'marca');
  if (brand && brand.type === 'marca' && !isInternalTransferCompany(brand.company)) {
    return { company: brand.company, source: 'palavra-chave' };
  }

  // Prioridade 4: não há nada para sugerir, o usuário decide.
  return { company: '', source: 'sem-sugestao' };
}

// Aplica a empresa escolhida para uma descrição bruta a TODAS as transações
// com essa mesma descrição (correção retroativa) e atualiza a regra
// aprendida correspondente. Mesmo padrão de learnAndApplyRetroactively em
// lib/categorization.ts, só que a chave é a Descrição em vez da Empresa —
// note que isso só atualiza o campo "company"; a cascata para "category"
// (recalcular a categoria quando a empresa muda) é feita separadamente por
// quem chama esta função, em app/actions.ts.
export function learnAndApplyCompanyRetroactively(
  description: string,
  newCompany: string,
  currentRules: CompanyRules,
  currentTransactions: Transaction[]
): { rules: CompanyRules; transactions: Transaction[]; retroactiveCount: number } {
  const normalizedDescription = normalizeDescriptionKey(description);

  // "Transferência interna" nunca vira regra Descrição -> Empresa nem se
  // propaga para outras transações com a mesma descrição: quem chama aplica
  // a Empresa só na transação escolhida (ver app/actions.ts).
  if (isInternalTransferCompany(newCompany)) {
    return { rules: currentRules, transactions: currentTransactions, retroactiveCount: 0 };
  }

  const updatedRules: CompanyRules = {
    ...currentRules,
    [normalizedDescription]: newCompany,
  };

  let retroactiveCount = 0;
  const updatedTransactions = currentTransactions.map((transaction) => {
    const isSameDescription = normalizeDescriptionKey(transaction.description) === normalizedDescription;
    if (isSameDescription && transaction.company !== newCompany) {
      retroactiveCount += 1;
      return { ...transaction, company: newCompany };
    }
    return transaction;
  });

  return { rules: updatedRules, transactions: updatedTransactions, retroactiveCount };
}
