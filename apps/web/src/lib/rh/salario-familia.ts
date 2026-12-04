// Filhos com direito a salário-família marcados na ficha do funcionário
// (funcionario.filhos_salario_familia). Sem banco: serve à folha e à tela.

export interface FilhoSalarioFamilia {
  nome: string;
  /** AAAA-MM-DD */
  nascimento: string;
  /** Filho inválido: tem direito sem limite de idade. */
  invalido?: boolean;
}

/** O filho conta na competência (AAAA-MM)? Já nascido no mês e com menos de 14
 *  anos — o mês em que faz 14 ainda conta, a mesma régua da ficha de admissão. */
export function filhoContaNoMes(f: FilhoSalarioFamilia, comp: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(f.nascimento ?? '');
  if (!m) return false;
  if (f.nascimento > `${comp}-31`) return false;
  if (f.invalido) return true;
  const faz14 = `${Number(m[1]) + 14}-${m[2]}-${m[3]}`;
  return faz14 > `${comp}-01`;
}

/** Cotas de salário-família na competência pelos filhos marcados na ficha. */
export function cotasDosFilhos(filhos: FilhoSalarioFamilia[] | null | undefined, comp: string): number {
  return (filhos ?? []).filter((f) => filhoContaNoMes(f, comp)).length;
}
