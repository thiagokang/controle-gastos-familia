// Lista única de Empresas para escolher, usada tanto na revisão do upload
// quanto na tela de Transações (ver docs/PRD.md, Empresa em "Registro de gasto
// e categorização"). Junta: todas as Empresas já usadas em transações salvas
// (inclusive as de Pix pessoa física, que nunca viram regra aprendida), as que
// vêm das regras aprendidas Descrição -> Empresa e as das palavras-chave do
// tipo marca. Uma fonte só garante que as duas telas nunca divirjam.

import type { CompanyKeyword } from './companyKeywordStore';
import type { CompanyRules, Transaction } from './types';

export function collectKnownCompanies(
  transactions: Transaction[],
  companyRules: CompanyRules,
  companyKeywords: CompanyKeyword[]
): string[] {
  return Array.from(
    new Set(
      [
        ...transactions.map((t) => t.company),
        ...Object.values(companyRules),
        ...companyKeywords.flatMap((r) => (r.type === 'marca' ? [r.company] : [])),
      ]
        .map((c) => c.trim())
        .filter((c) => c !== '')
    )
  ).sort((a, b) => a.localeCompare(b, 'pt-BR'));
}
