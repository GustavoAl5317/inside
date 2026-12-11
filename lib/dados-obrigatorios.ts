/**
 * Dados que o Omie exige de um cliente e que o Bitrix nem sempre traz.
 *
 * Faltando qualquer um deles o envio falha no meio, depois de já ter criado
 * pedidos: sem UF o Omie recusa a OS com "Cidade não cadastrada para o Código
 * [SAO PAULO]", e sem CNPJ não dá para cadastrar o cliente. Por isso a conferência
 * acontece no formulário, antes de prosseguir.
 */

const digitos = (v: unknown) => String(v ?? '').replace(/\D/g, '')

/**
 * Cliente estrangeiro: sem CNPJ, ligado a um cadastro "EX" do Omie escolhido no
 * card (customer.clienteOmieExterior). Cidade e UF continuam obrigatórias: são a
 * cidade da prestação na OS, que o cadastro do Omie não tem.
 */
export function ehEstrangeiro(customer: any): boolean {
  return customer?.estrangeiro === true
}

/** CNPJ ausente ou só de zeros: no Omie ele casa com outro cadastro qualquer. */
export function cnpjVazioOuZerado(cnpj: unknown): boolean {
  const d = digitos(cnpj)
  return !d || /^0+$/.test(d)
}

/** Lista o que falta num cliente, em português, para mostrar na tela. */
export function faltaNoCliente(customer: any): string[] {
  const faltando: string[] = []
  if (ehEstrangeiro(customer)) {
    if (!Number(customer?.clienteOmieExterior?.codigo)) faltando.push('cadastro estrangeiro no Omie')
  } else if (digitos(customer?.cnpj).length !== 14 || cnpjVazioOuZerado(customer?.cnpj)) {
    faltando.push('CNPJ')
  }
  if (!String(customer?.name ?? '').trim()) faltando.push('razão social')
  if (!String(customer?.city ?? '').trim()) faltando.push('cidade')
  if (!String(customer?.state ?? '').trim()) faltando.push('UF')
  if (!String(customer?.contactName ?? '').trim()) faltando.push('contato')
  return faltando
}

/**
 * Mensagem única para o toast: "Cliente X: falta UF, contato · Cliente Y: falta CNPJ".
 * Devolve string vazia quando não falta nada.
 */
export function resumoPendencias(entradas: Array<{ nome: string; faltando: string[] }>): string {
  return entradas
    .filter(e => e.faltando.length)
    .map(e => `${e.nome || 'Cliente sem nome'}: falta ${e.faltando.join(', ')}`)
    .join(' · ')
}
