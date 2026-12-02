// Carrega a lista de palavras-chave de Empresa de data/company-keywords.json.
//
// A lista é privada (revela onde a família compra), por isso fica em data/,
// fora do Git, e nunca no código. Formato: ver
// docs/company-keywords.example.json. Usado pelo app e pelo eval.
//
// Arquivo ausente ou inválido não é erro fatal: o motor segue com a lista
// vazia (sem sugestões por palavra-chave) e um aviso é impresso no terminal.

import { promises as fs } from 'fs';
import path from 'path';

export type CompanyKeywordMatch = 'contem' | 'palavra' | 'inicio';

interface BaseKeyword {
  keyword: string;
  match: CompanyKeywordMatch;
  // Se a descrição contiver um destes textos, a palavra-chave é ignorada.
  exclusions?: string[];
}

// "marca" sugere um nome fixo de Empresa. "intermediario" indica cobrança via
// app: o motor não sugere nome nenhum.
export type CompanyKeyword =
  | (BaseKeyword & { type: 'marca'; company: string })
  | (BaseKeyword & { type: 'intermediario'; app: string });

const FILE_NAME = 'data/company-keywords.json';
const MATCH_MODES: CompanyKeywordMatch[] = ['contem', 'palavra', 'inicio'];

// Evita repetir o mesmo aviso a cada leitura enquanto o app está no ar.
let lastWarning = '';

function isFilledString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

// Devolve o problema encontrado na entrada, ou null se ela for válida.
function findProblem(entry: unknown): string | null {
  if (typeof entry !== 'object' || entry === null) return 'não é um objeto';
  const { keyword, type, company, app, match, exclusions } = entry as Record<string, unknown>;

  if (!isFilledString(keyword)) return '"keyword" vazio ou ausente';
  if (!MATCH_MODES.includes(match as CompanyKeywordMatch)) return '"match" deve ser contem, palavra ou inicio';
  if (exclusions !== undefined && !(Array.isArray(exclusions) && exclusions.every(isFilledString))) {
    return '"exclusions" deve ser uma lista de textos não vazios';
  }
  if (type === 'marca') {
    if (!isFilledString(company)) return 'marca precisa de "company"';
    if (app !== undefined) return 'marca não aceita "app"';
    return null;
  }
  if (type === 'intermediario') {
    if (!isFilledString(app)) return 'intermediario precisa de "app"';
    if (company !== undefined) return 'intermediario não aceita "company"';
    return null;
  }
  return '"type" deve ser marca ou intermediario';
}

function parseKeywords(raw: string): CompanyKeyword[] {
  const data: unknown = JSON.parse(raw);
  if (!Array.isArray(data)) throw new Error('o conteúdo deve ser uma lista');
  data.forEach((entry, index) => {
    const problem = findProblem(entry);
    if (problem) throw new Error(`entrada ${index + 1}: ${problem}`);
  });
  return data as CompanyKeyword[];
}

// Lê o arquivo a cada chamada, para que mudanças na lista valham sem
// reiniciar o app.
export async function loadCompanyKeywords(): Promise<CompanyKeyword[]> {
  try {
    const raw = await fs.readFile(path.join(process.cwd(), 'data', 'company-keywords.json'), 'utf-8');
    const keywords = parseKeywords(raw);
    lastWarning = '';
    return keywords;
  } catch (error) {
    const reason =
      (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'arquivo não encontrado' : (error as Error).message;
    const warning = `Aviso: ${FILE_NAME} indisponível (${reason}). Seguindo sem sugestões de Empresa por palavra-chave.`;
    if (warning !== lastWarning) console.warn(warning);
    lastWarning = warning;
    return [];
  }
}
