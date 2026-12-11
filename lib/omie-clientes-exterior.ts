import 'server-only'

/**
 * Clientes estrangeiros cadastrados no Omie (estado "EX").
 *
 * Cliente de fora não tem CNPJ, e o envio ao Omie acha o cliente pelo CNPJ. Com
 * o CNPJ zerado a busca do Omie devolvia outro cadastro ("GUIA DE ARRECADAÇÃO
 * ESTADUAL"), e a OS sairia nele. Por isso o cliente estrangeiro é escolhido no
 * card a partir desta lista, e o envio usa o código do Omie direto.
 *
 * O cadastro do estrangeiro é feito à mão no Omie (estado "EX - Exterior" e
 * país). Cada filial é uma conta Omie separada, com os seus estrangeiros.
 */

const URL_CLIENTES = 'https://app.omie.com.br/api/v1/geral/clientes/'

type Filial = 'barueri' | 'es'

export type ClienteExteriorOmie = {
  filial: Filial
  codigo: number
  razao: string
  codigoPais: string
}

function credenciais(filial: Filial) {
  return filial === 'es'
    ? { app_key: process.env.OMIE_APP_KEY_2, app_secret: process.env.OMIE_APP_SECRET_2 }
    : { app_key: process.env.OMIE_APP_KEY_1, app_secret: process.env.OMIE_APP_SECRET_1 }
}

/** A lista muda raramente e a varredura percorre todos os clientes da conta. */
let cache: { em: number; clientes: ClienteExteriorOmie[] } | null = null
const CACHE_MS = 10 * 60 * 1000

async function daFilial(filial: Filial): Promise<ClienteExteriorOmie[]> {
  const { app_key, app_secret } = credenciais(filial)
  if (!app_key || !app_secret) return []

  const out: ClienteExteriorOmie[] = []
  let pagina = 1
  while (true) {
    const resp = await fetch(URL_CLIENTES, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        call: 'ListarClientes', app_key, app_secret,
        param: [{ pagina, registros_por_pagina: 500, apenas_importado_api: 'N' }],
      }),
      cache: 'no-store',
    })
    const data: any = await resp.json().catch(() => null)
    if (!data || data.faultstring) {
      throw new Error(`Omie (${filial}): ${data?.faultstring ?? `HTTP ${resp.status}`}`)
    }
    for (const c of (data.clientes_cadastro ?? [])) {
      const exterior = String(c?.estado ?? '').toUpperCase() === 'EX' || String(c?.exterior ?? '').toUpperCase() === 'S'
      if (!exterior || String(c?.inativo ?? 'N').toUpperCase() === 'S') continue
      const codigo = Number(c?.codigo_cliente_omie)
      if (!codigo) continue
      out.push({
        filial, codigo,
        razao: String(c?.razao_social || c?.nome_fantasia || '').trim(),
        codigoPais: String(c?.codigo_pais ?? '').trim(),
      })
    }
    const totalPaginas = Number(data.total_de_paginas ?? 1)
    if (!Number.isFinite(totalPaginas) || pagina >= totalPaginas) break
    pagina++
  }
  return out
}

/** Estrangeiros ativos das duas filiais, por nome. */
export async function listarClientesExteriorOmie(): Promise<ClienteExteriorOmie[]> {
  if (cache && Date.now() - cache.em < CACHE_MS) return cache.clientes
  const [barueri, es] = await Promise.all([daFilial('barueri'), daFilial('es')])
  const clientes = [...barueri, ...es].sort((a, b) => a.razao.localeCompare(b.razao, 'pt-BR'))
  cache = { em: Date.now(), clientes }
  return clientes
}
