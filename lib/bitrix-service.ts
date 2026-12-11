import { formatCNPJ, normalizeCNPJDigits } from './utils'
import { proximoNumeroOc, type CamposFinanceiros } from './oc-numbers'
import { casaBusca, termoPrincipal } from './busca'
import { consultarCep, consultarCnpj } from './cnpj-lookup'
import { cortarNoLimite, OMIE_LIMITES_EMPRESA } from './omie-limites'

interface BitrixDeal {
  id: string;
  stageId: string;
  title: string;
  createdTime: string;
  updatedTime: string;
}

export interface BitrixStage {
  STATUS_ID: string;
  NAME: string;
  SORT: number;
  ENTITY_ID: string;
  COLOR?: string;
  CATEGORY_ID?: number;
  SYSTEM?: string;
  SEMANTICS?: string;
}

export interface BitrixInsideSalesItem {
  id: number;
  title: string;
  xmlId?: string | number;
  stageId: string;
  categoryId?: number;
  createdTime?: string;
  updatedTime?: string;
  companyId?: number;    // ID da empresa (negócio) vinculada
  companyName?: string;  // Nome da empresa, preenchido via batch lookup
}

export interface BitrixCRMCompany {
  id: number;
  name: string;
  cnpj?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  address?: string;
  neighborhood?: string;
  number?: string;
  phone?: string;
  email?: string;
  stateRegistration?: string;
  complement?: string;
  contactName?: string;
}

export interface BitrixUser {
  id: number;
  name: string;
  lastName?: string;
  fullName: string;
  email?: string;
}

export interface BitrixSupplier {
  id: string
  name: string           // DISTRIBUIDOR / FORNECEDOR
  cnpj: string           // CNPJ
  ie: string             // IE
  email: string          // EMAIL
  contato: string        // CONTATO
  telefone1: string      // TELEFONE1
  telefone2: string      // TELEFONE2
  endereco: string       // ENDERECO
  numero: string         // NUMERO
  complemento: string    // COMPLEMENTO
  bairro: string         // BAIRRO
  cidade: string         // CIDADE
  estado: string         // ESTADO
  cep: string            // CEP
  enderecoCompleto: string // ENDERECO_COMPLETO
}

export interface CardDetails {
  item: any;
  clientCompany: BitrixCRMCompany | null;
  assignedUser: BitrixUser | null;
}

interface BitrixApiResponse<T> {
  result: T;
  error?: { error: string; error_description: string };
}

const BITRIX_BASE_URL = 'https://interatell.bitrix24.com.br/rest/189/s00kb52tz12l8xo6';
const ENTITY_TYPE_ID = 129;
const PIPELINE_CATEGORY_ID = 13;
const STAGE_ENTITY_ID = `DYNAMIC_${ENTITY_TYPE_ID}_STAGE_${PIPELINE_CATEGORY_ID}`;
const APPROVAL_STAGE_ID = `DT${ENTITY_TYPE_ID}_${PIPELINE_CATEGORY_ID}:UC_3YHNVC`;
// Nova constante para a etapa "6 - Ag. Aprov. Ger. Financeiro"
const FINANCIAL_APPROVAL_STAGE_ID = `DT${ENTITY_TYPE_ID}_${PIPELINE_CATEGORY_ID}:UC_FINANCIAL`;

const JSON_HEADERS = { 'Content-Type': 'application/json', 'Accept': 'application/json' };

const isClosedStage = (s?: string) =>
  !!s && (s.endsWith(':SUCCESS') || s.endsWith(':FAIL'));

function parseStoredCNPJ(value: string): string {
  const digits = normalizeCNPJDigits(value)
  return digits.length === 14 ? formatCNPJ(digits) : value.trim()
}

/**
 * HTTP utils
 */
async function bPost<T = any>(path: string, body: any): Promise<T> {
  const r = await fetch(`${BITRIX_BASE_URL}${path}`, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  if (!r.ok) throw new Error(`Bitrix POST ${path} → ${r.status} ${r.statusText}`);
  const j = await r.json();
  if (j?.error) throw new Error(j?.error_description || j?.error);
  return j as T;
}

async function bGet<T = any>(path: string): Promise<T> {
  const r = await fetch(`${BITRIX_BASE_URL}${path}`, {
    method: 'GET',
    headers: JSON_HEADERS,
    cache: 'no-store',
  });
  if (!r.ok) throw new Error(`Bitrix GET ${path} → ${r.status} ${r.statusText}`);
  const j = await r.json();
  if (j?.error) throw new Error(j?.error_description || j?.error);
  return j as T;
}

/**
 * Resolve por ID interno (seguro): 400/404 => null
 */
async function getItemByInternalIdSafe(id: string) {
  try {
    const j: any = await bGet(
      `/crm.item.get.json?entityTypeId=${ENTITY_TYPE_ID}&id=${encodeURIComponent(id)}`
    );
    return j?.result?.item ?? null;
  } catch (e) {
    if (e instanceof Error && /→ (400|404) /.test(e.message)) return null;
    throw e;
  }
}

/**
 * Resolve por xmlId (variações de filtro)
 */
async function getItemByXmlId(xmlId: string) {
  const tries = [
    { categoryId: PIPELINE_CATEGORY_ID, '=xmlId': xmlId },
    { categoryId: PIPELINE_CATEGORY_ID, 'xmlId': xmlId },
    { categoryId: PIPELINE_CATEGORY_ID, '=XML_ID': xmlId },
    { categoryId: PIPELINE_CATEGORY_ID, 'XML_ID': xmlId },
  ];
  for (const filter of tries) {
    const j: any = await bPost('/crm.item.list.json', {
      entityTypeId: ENTITY_TYPE_ID,
      filter,
      select: ['id', 'title', 'xmlId', 'stageId', 'createdTime', 'updatedTime', 'categoryId'],
      order: { id: 'desc' },
      start: 0,
    });
    const items = Array.isArray(j.result) ? j.result : (j.result?.items || []);
    if (items.length) return items[0];
  }
  return null;
}

/**
 * Normaliza entrada:
 * - "AAAA.NNNN" → xmlId = "NNNN"
 * - "NNNN"      → tenta xmlId primeiro e, se não achar, tenta ID interno
 */
function normalizeInputForLookup(raw: string) {
  const s = String(raw || '').trim();
  if (!s) return { xmlIdCandidate: '', numericId: '' };
  if (s.includes('.')) {
    const parts = s.split('.');
    const xml = parts[1]?.trim() || s;
    return { xmlIdCandidate: xml, numericId: '' };
  }
  if (/^\d+$/.test(s)) {
    return { xmlIdCandidate: s, numericId: s };
  }
  return { xmlIdCandidate: s, numericId: '' };
}

export class BitrixService {
  /**
   * Busca item dinâmico por XML_ID (preferência) ou ID interno
   */
  static async getDeal(dealId: string): Promise<BitrixDeal | null> {
    try {
      const { xmlIdCandidate, numericId } = normalizeInputForLookup(dealId);

      // 1) xmlId primeiro (evita 400 do item.get)
      let item: any = null;
      if (xmlIdCandidate) {
        item = await getItemByXmlId(xmlIdCandidate);
      }

      // 2) fallback: ID interno (seguro)
      if (!item && numericId) {
        item = await getItemByInternalIdSafe(numericId);
      }

      if (!item) return null;

      const deal: BitrixDeal = {
        id: String(item.id ?? item.ID ?? ''),
        stageId: String(item.stageId ?? item.STAGE_ID ?? item.stage_id ?? ''),
        title: String(item.title ?? item.TITLE ?? ''),
        createdTime: String(item.createdTime ?? item.DATE_CREATE ?? ''),
        updatedTime: String(item.updatedTime ?? item.DATE_MODIFY ?? ''),
      };

      if (!deal.stageId) {
        console.warn('Bitrix getDeal: stageId vazio. Item recebido:', item);
      }

      return deal;
    } catch (error) {
      console.error('Erro ao buscar negócio no Bitrix:', error);
      return null;
    }
  }

  /**
   * Atualiza a etapa de um negócio no Bitrix
   */
  static async updateDealStage(dealId: string, newStageId: string): Promise<{
    success: boolean;
    message: string;
    updatedDeal?: BitrixDeal;
  }> {
    try {
      const { xmlIdCandidate, numericId } = normalizeInputForLookup(dealId);
      
      // Primeiro, vamos buscar o deal para obter o ID interno
      const deal = await this.getDeal(dealId);
      if (!deal) {
        return {
          success: false,
          message: 'Negócio não encontrado no Bitrix24'
        };
      }

      // Usar o ID interno do deal para a atualização
      const updateData = {
        entityTypeId: ENTITY_TYPE_ID,
        id: deal.id,
        fields: {
          stageId: newStageId
        }
      };

      console.log('Atualizando deal no Bitrix:', updateData);

      const response: any = await bPost('/crm.item.update.json', updateData);
      
      if (response.result) {
        // Buscar o deal atualizado para confirmar a mudança
        const updatedDeal = await this.getDeal(dealId);
        
        return {
          success: true,
          message: `Negócio movido com sucesso para a nova etapa`,
          updatedDeal: updatedDeal || undefined
        };
      } else {
        return {
          success: false,
          message: 'Falha ao atualizar o negócio no Bitrix24'
        };
      }
    } catch (error) {
      console.error('Erro ao atualizar etapa do negócio:', error);
      return {
        success: false,
        message: `Erro ao mover negócio: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      };
    }
  }

  /**
   * Move o negócio para a etapa "6 - Ag. Aprov. Ger. Financeiro"
   */
  static async moveDealToFinancialApproval(dealId: string): Promise<{
    success: boolean;
    message: string;
    updatedDeal?: BitrixDeal;
  }> {
    // Primeiro, vamos descobrir qual é o ID correto da etapa "6 - Ag. Aprov. Ger. Financeiro"
    try {
      const stages = await this.getStages();
      const financialStage = stages.find(stage => 
        stage.NAME.includes('Ag. Aprov. Ger. Financeiro') || 
        stage.NAME.includes('6 -') ||
        stage.NAME.toLowerCase().includes('financeiro')
      );

      if (!financialStage) {
        return {
          success: false,
          message: 'Etapa "6 - Ag. Aprov. Ger. Financeiro" não encontrada no funil'
        };
      }

      console.log('Etapa financeira encontrada:', financialStage);

      return await this.updateDealStage(dealId, financialStage.STATUS_ID);
    } catch (error) {
      console.error('Erro ao mover para aprovação financeira:', error);
      return {
        success: false,
        message: `Erro ao mover para aprovação financeira: ${error instanceof Error ? error.message : 'Erro desconhecido'}`
      };
    }
  }

  /**
   * Grava os campos "Sistema Financeiro (Omie)" do card de Inside Sales.
   *
   * Substitui a gravação em ufCrm3OmieNumerosOrdens, campo que não existe nesse
   * card — o Bitrix ignorava em silêncio e os números nunca apareciam.
   */
  static async updateCardFinanceFields(bitrixDealId: string, campos: CamposFinanceiros): Promise<void> {
    const deal = await this.getDeal(bitrixDealId)
    if (!deal) throw new Error(`Card do Bitrix não encontrado para o negócio ${bitrixDealId}.`)
    await bPost('/crm.item.update.json', {
      entityTypeId: ENTITY_TYPE_ID,
      id: deal.id,
      fields: {
        ufCrm7_1702651646: campos.compra,         // Número Pedido de Compra
        ufCrm7_1702651690: campos.compraServico,  // Número Pedido de Compra Serviço
        ufCrm7_1702651668: campos.venda,          // Número Pedido de Venda
        ufCrm7_1702651712: campos.ordemServico,   // Número Ordem de Serviço
      },
    })
  }

  // ─── Número de Ordem de Compra (lista #35) ───────────────────────────────────
  // Um item por Ordem de Compra (um por fornecedor) e um por OS de serviço
  // Interatell. NAME é o número ("9178/26"); IDs confirmados via lists.field.get.
  private static readonly OC_LIST = {
    id: 35, cliente: 'PROPERTY_131', proposta: 'PROPERTY_133', observacao: 'PROPERTY_135',
  } as const

  /**
   * Cria o próximo Número de Ordem de Compra na lista #35.
   *
   * A sequência sai dos itens mais recentes. Dois cadastros no mesmo instante —
   * pelo app ou à mão na lista — podem pegar o mesmo número: o Bitrix não trava.
   */
  static async createOcNumber(dados: {
    cliente: string; proposta: string; observacao: string
  }): Promise<{ number: string; elementId: number }> {
    const L = BitrixService.OC_LIST
    const recentes: any = await bPost('/lists.element.get.json', {
      IBLOCK_TYPE_ID: 'lists', IBLOCK_ID: L.id, ELEMENT_ORDER: { ID: 'DESC' },
    })
    const nomes = (Array.isArray(recentes?.result) ? recentes.result : [])
      .map((e: any) => String(e?.NAME ?? ''))
    const hoje = new Date()
    const number = proximoNumeroOc(nomes, hoje.getFullYear())
    const dd = String(hoje.getDate()).padStart(2, '0')
    const mm = String(hoje.getMonth() + 1).padStart(2, '0')

    const criado: any = await bPost('/lists.element.add.json', {
      IBLOCK_TYPE_ID: 'lists', IBLOCK_ID: L.id,
      // Obrigatório na API, embora os itens cadastrados à mão não tenham código.
      ELEMENT_CODE: `oc-${number.replace('/', '-')}-${Date.now()}`,
      fields: {
        NAME: number,
        // Mesmo formato que a lista devolve nos itens criados à mão.
        ACTIVE_FROM: `${dd}/${mm}/${hoje.getFullYear()} 00:00:00`,
        [L.cliente]: dados.cliente,
        [L.proposta]: dados.proposta,
        [L.observacao]: dados.observacao,
      },
    })
    const elementId = Number(criado?.result)
    if (!elementId) throw new Error(`Bitrix não devolveu o item criado para a OC ${number}.`)
    return { number, elementId }
  }

  /**
   * Etapas do funil
   */
  static async getStages(): Promise<BitrixStage[]> {
    try {
      const data: BitrixApiResponse<BitrixStage[]> = await bGet(
        `/crm.status.entity.items.json?ENTITY_ID=${encodeURIComponent(STAGE_ENTITY_ID)}`
      );
      return (data.result || []).slice().sort((a, b) => a.SORT - b.SORT);
    } catch (error) {
      console.error('Erro ao buscar etapas do Bitrix:', error);
      return [];
    }
  }

  /**
   * Aprovação (nunca aprova fechado)
   */
  static async isDealApproved(dealId: string): Promise<{
    approved: boolean;
    currentStage?: string;
    currentStageName?: string;
    approvalStage: string;
    message: string;
  }> {
    try {
      const deal = await this.getDeal(dealId);
      if (!deal) {
        return { approved: false, approvalStage: APPROVAL_STAGE_ID, message: 'Negócio não encontrado no Bitrix24' };
      }
      if (!deal.stageId) {
        return {
          approved: false,
          currentStage: '',
          approvalStage: APPROVAL_STAGE_ID,
          message: 'Este negócio não possui stageId na resposta do Bitrix.',
        };
      }

      // bloquear fechados
      if (isClosedStage(deal.stageId)) {
        const closedMsg = deal.stageId.endsWith(':SUCCESS') ? 'ganho' : 'perdido';
        const name = await this.getStageName(deal.stageId);
        return {
          approved: false,
          currentStage: deal.stageId,
          currentStageName: name,
          approvalStage: APPROVAL_STAGE_ID,
          message: `Negócio fechado (${closedMsg}). Etapa: ${name}.`,
        };
      }

      const stages = await this.getStages();
      if (!stages.length) {
        return {
          approved: false,
          currentStage: deal.stageId,
          approvalStage: APPROVAL_STAGE_ID,
          message: 'Não foi possível carregar as etapas do funil',
        };
      }

      const approvalStageIndex = stages.findIndex(s => s.STATUS_ID === APPROVAL_STAGE_ID);
      if (approvalStageIndex === -1) {
        return {
          approved: false,
          currentStage: deal.stageId,
          approvalStage: APPROVAL_STAGE_ID,
          message: 'Etapa de aprovação não encontrada no funil',
        };
      }

      let currentStageIndex = stages.findIndex(s => s.STATUS_ID === deal.stageId);
      if (currentStageIndex === -1) {
        const suffix = deal.stageId.includes(':') ? deal.stageId.split(':')[1] : deal.stageId;
        if (suffix) {
          currentStageIndex = stages.findIndex(
            s => s.STATUS_ID.endsWith(suffix) || s.STATUS_ID.includes(suffix)
          );
        }
      }

      if (currentStageIndex === -1) {
        return {
          approved: false,
          currentStage: deal.stageId,
          approvalStage: APPROVAL_STAGE_ID,
          message: `Etapa atual do negócio não encontrada no funil. ID: ${deal.stageId}.`,
        };
      }

      const currentStageName = stages[currentStageIndex]?.NAME || 'Etapa desconhecida';
      const approved = currentStageIndex > approvalStageIndex; // passou da aprovação

      return {
        approved,
        currentStage: deal.stageId,
        currentStageName,
        approvalStage: APPROVAL_STAGE_ID,
        message: approved
          ? `Negócio aprovado. Etapa atual: ${currentStageName}`
          : `Negócio aguardando aprovação. Etapa atual: ${currentStageName}`,
      };
    } catch (error) {
      console.error('Erro ao verificar aprovação do negócio:', error);
      return {
        approved: false,
        approvalStage: APPROVAL_STAGE_ID,
        message: `Erro ao verificar aprovação: ${error instanceof Error ? error.message : 'Erro desconhecido'}`,
      };
    }
  }

  // ─── Detalhes completos de um item de inside sales ───────────────────────────

  /**
   * Retorna o item completo via crm.item.get (todos os campos, incluindo companyId)
   */
  static async getFullInsideSalesItem(id: number): Promise<any | null> {
    try {
      const j: any = await bGet(
        `/crm.item.get.json?entityTypeId=${ENTITY_TYPE_ID}&id=${id}`
      )
      return j?.result?.item ?? null
    } catch (error) {
      console.error('Erro ao buscar detalhes do item:', error)
      return null
    }
  }

  // ─── Empresa CRM por ID ───────────────────────────────────────────────────────

  /**
   * Busca empresa do CRM por ID e extrai CNPJ automaticamente dos campos custom
   */
  static async getCRMCompanyById(id: number): Promise<{
    id: number; name: string; cnpj?: string; city?: string; state?: string;
    zipCode?: string; address?: string; neighborhood?: string; number?: string;
    phone?: string; email?: string; stateRegistration?: string;
  } | null> {
    try {
      const j: any = await bGet(`/crm.company.get.json?id=${id}`)
      const c = j?.result
      if (!c) return null

      // Detecta CNPJ em qualquer campo da resposta
      let cnpj: string | undefined
      for (const val of Object.values(c)) {
        if (typeof val === 'string') {
          const parsed = parseStoredCNPJ(val)
          if (normalizeCNPJDigits(parsed).length === 14) { cnpj = parsed; break }
        }
      }

      const phone = Array.isArray(c.PHONE) ? c.PHONE[0]?.VALUE : undefined
      const email = Array.isArray(c.EMAIL) ? c.EMAIL[0]?.VALUE : undefined

      return {
        id: Number(c.ID),
        name: String(c.TITLE || ''),
        cnpj,
        city: String(c.ADDRESS_CITY || c.CITY || '').trim() || undefined,
        state: String(c.ADDRESS_REGION || c.ADDRESS_PROVINCE || '').replace(/^.+\|/, '').trim() || undefined,
        zipCode: String(c.ADDRESS_POSTAL_CODE || '').trim() || undefined,
        address: String(c.ADDRESS || '').trim() || undefined,
        neighborhood: String(c.ADDRESS_2 || '').trim() || undefined,
        number: undefined,
        phone: phone || undefined,
        email: email || undefined,
        stateRegistration: undefined,
      }
    } catch (error) {
      console.error('Erro ao buscar empresa CRM:', error)
      return null
    }
  }

  // ─── Usuário Bitrix24 ─────────────────────────────────────────────────────────

  /**
   * Retorna os dados de um usuário pelo ID (responsável pelo item)
   */
  static async getBitrixUser(id: number): Promise<BitrixUser | null> {
    try {
      const j: any = await bPost('/user.get.json', { ID: id })
      const u = Array.isArray(j.result) ? j.result[0] : null
      if (!u) return null
      const name = String(u.NAME || '').trim()
      const lastName = String(u.LAST_NAME || '').trim()
      return {
        id: Number(u.ID),
        name,
        lastName,
        fullName: [name, lastName].filter(Boolean).join(' '),
        email: String(u.EMAIL || '').trim() || undefined,
      }
    } catch (error) {
      console.error('Erro ao buscar usuário:', error)
      return null
    }
  }

  /**
   * Busca usuários do Bitrix24 por nome/sobrenome (para o admin conceder acessos).
   */
  static async searchBitrixUsers(query: string): Promise<BitrixUser[]> {
    const q = String(query || '').trim()
    const mapUser = (u: any): BitrixUser => {
      const name = String(u.NAME || '').trim()
      const lastName = String(u.LAST_NAME || '').trim()
      return {
        id: Number(u.ID),
        name,
        lastName,
        fullName: [name, lastName].filter(Boolean).join(' ') || String(u.LOGIN || `Usuário ${u.ID}`),
        email: String(u.EMAIL || '').trim() || undefined,
      }
    }

    try {
      if (!q) {
        const j: any = await bPost('/user.get.json', { FILTER: { ACTIVE: true }, start: 0 })
        const items: any[] = Array.isArray(j.result) ? j.result : []
        return items.map(mapUser)
      }

      // Duas consultas (nome e sobrenome) + merge sem duplicar por ID.
      const [byName, byLastName] = await Promise.all([
        bPost('/user.get.json', { FILTER: { '%NAME': q, ACTIVE: true }, start: 0 }).catch(() => ({ result: [] })),
        bPost('/user.get.json', { FILTER: { '%LAST_NAME': q, ACTIVE: true }, start: 0 }).catch(() => ({ result: [] })),
      ]) as any[]

      const seen = new Set<number>()
      const out: BitrixUser[] = []
      for (const list of [byName?.result, byLastName?.result]) {
        for (const u of (Array.isArray(list) ? list : [])) {
          const id = Number(u.ID)
          if (seen.has(id)) continue
          seen.add(id)
          out.push(mapUser(u))
        }
      }
      return out
    } catch (error) {
      console.error('Erro ao buscar usuários do Bitrix:', error)
      return []
    }
  }

  // ─── CRM Empresas ────────────────────────────────────────────────────────────

  /**
   * Busca empresas do CRM Bitrix24 por nome, com paginação.
   *
   * É a base de clientes do portal: a mesma de onde vem a empresa do negócio.
   * O CNPJ não está na empresa e sim no requisito, então não dá para filtrar por
   * ele aqui — quem escolhe uma empresa chama getCRMCompanyFullDetails para
   * trazer CNPJ, IE, endereço e contato.
   *
   * A base tem ~2400 empresas e o Bitrix devolve 50 por página. Sem `query` vem
   * só a primeira página — listar tudo custaria ~48 chamadas para uma lista que
   * ninguém rola. Com busca, pagina até `limit`.
   */
  static async searchCRMCompanies(query: string, limit = 200): Promise<Array<{
    id: number; name: string; cnpj?: string; city?: string; state?: string
  }>> {
    const busca = String(query ?? '').trim()
    // O Bitrix só acha o texto em sequência: "vernova eletricas" não acha
    // "GE VERNOVA E&S ELÉTRICAS". Vai a palavra mais longa e as outras são
    // conferidas aqui, sem acento e em qualquer ordem.
    const q = termoPrincipal(busca)
    const teto = q ? limit : 50
    const out: Array<{ id: number; name: string; cnpj?: string; city?: string; state?: string }> = []
    try {
      let start = 0
      while (out.length < teto) {
        const j: any = await bPost('/crm.company.list.json', {
          // Filtro vazio traz tudo; o Bitrix recusa '%TITLE' com string vazia.
          ...(q ? { filter: { '%TITLE': q } } : {}),
          select: ['ID', 'TITLE', 'ADDRESS_CITY', 'ADDRESS_PROVINCE', 'ADDRESS_REGION'],
          order: { TITLE: 'ASC' },
          start,
        })
        const items: any[] = Array.isArray(j?.result) ? j.result : []
        for (const i of items) {
          if (!casaBusca(busca, i.TITLE)) continue
          out.push({
            id: Number(i.ID),
            name: String(i.TITLE || ''),
            // No portal da Interatell o endereço da empresa costuma vir vazio:
            // ADDRESS_REGION é a cidade e ADDRESS_PROVINCE o estado, como no
            // requisito (ver getCRMCompanyFullDetails).
            city: String(i.ADDRESS_REGION || i.ADDRESS_CITY || '').trim() || undefined,
            state: String(i.ADDRESS_PROVINCE || '').trim() || undefined,
          })
        }
        const next = Number(j?.next)
        if (!items.length || !Number.isFinite(next) || next <= start) break
        start = next
      }
      return out.slice(0, teto)
    } catch (error) {
      console.error('Erro ao buscar empresas no CRM:', error)
      return out
    }
  }

  /**
   * Cards de Inside Sales com os campos "Sistema Financeiro (Omie)" preenchidos.
   *
   * Esses campos guardam linhas como "OC 9174/26 - 2602010345 - HW": o primeiro
   * número é o da lista #35 e o segundo é o do pedido no Omie. É o único vínculo
   * entre os dois sistemas, e é por ele que a planilha de status liga a Ordem de
   * Compra do Omie ao negócio, ao cliente e ao Pedido de Venda.
   *
   * Cliente e Account são resolvidos no fim, uma vez por id distinto.
   */
  static async listInsideSalesCardsComFinanceiro(): Promise<Array<{
    proposta: string; cliente: string; account: string
    compra: string; compraServico: string; venda: string; ordemServico: string
  }>> {
    const CAMPOS = {
      compra:        'ufCrm7_1702651646',
      compraServico: 'ufCrm7_1702651690',
      venda:         'ufCrm7_1702651668',
      ordemServico:  'ufCrm7_1702651712',
    } as const

    const cards: any[] = []
    for (let start = 0; ; ) {
      const j: any = await bPost('/crm.item.list.json', {
        entityTypeId: ENTITY_TYPE_ID,
        // Só o que já foi ao Omie: card sem número de pedido não entra na planilha.
        filter: { [`!=${CAMPOS.compra}`]: '' },
        select: ['id', 'title', 'xmlId', 'companyId', 'assignedById', ...Object.values(CAMPOS)],
        order: { id: 'desc' },
        start,
      }).catch(() => null)
      const lote: any[] = j?.result?.items ?? []
      cards.push(...lote)
      if (j?.next == null || !lote.length) break
      start = Number(j.next)
    }

    const empresas = new Map<number, string>()
    const usuarios = new Map<number, string>()
    for (const c of cards) {
      const e = Number(c.companyId ?? 0), u = Number(c.assignedById ?? 0)
      if (e > 0) empresas.set(e, '')
      if (u > 0) usuarios.set(u, '')
    }
    // Em lote: uma consulta por empresa e por usuário deixava a varredura
    // lenta demais quando o período tem centenas de cards.
    const emLotes = <T,>(itens: T[], tamanho: number) => {
      const lotes: T[][] = []
      for (let i = 0; i < itens.length; i += tamanho) lotes.push(itens.slice(i, i + tamanho))
      return lotes
    }

    for (const lote of emLotes([...empresas.keys()], 50)) {
      for (let start = 0; ; ) {
        const j: any = await bPost('/crm.company.list.json', {
          filter: { ID: lote },
          select: ['ID', 'TITLE'],
          start,
        }).catch(() => null)
        for (const e of (j?.result ?? [])) empresas.set(Number(e.ID), String(e.TITLE ?? '').trim())
        if (j?.next == null) break
        start = Number(j.next)
      }
    }

    // `user.get` consulta um id por vez, então vai pelo `batch`, que aceita 50
    // comandos por requisição.
    for (const lote of emLotes([...usuarios.keys()], 50)) {
      const cmd: Record<string, string> = {}
      lote.forEach((id, i) => { cmd[`u${i}`] = `user.get?ID=${id}` })
      const j: any = await bPost('/batch.json', { halt: 0, cmd }).catch(() => null)
      const resultados = j?.result?.result ?? {}
      lote.forEach((id, i) => {
        const u = (resultados[`u${i}`] ?? [])[0]
        if (!u) return
        usuarios.set(id, [String(u.NAME ?? '').trim(), String(u.LAST_NAME ?? '').trim()].filter(Boolean).join(' '))
      })
    }

    return cards.map(c => ({
      // A planilha usa "2025 10463"; o card guarda "2025.10463" no xmlId.
      proposta: String(c.xmlId ?? '').trim() || String(c.title ?? '').trim(),
      cliente: empresas.get(Number(c.companyId ?? 0)) ?? '',
      account: usuarios.get(Number(c.assignedById ?? 0)) ?? '',
      compra:        String(c[CAMPOS.compra] ?? ''),
      compraServico: String(c[CAMPOS.compraServico] ?? ''),
      venda:         String(c[CAMPOS.venda] ?? ''),
      ordemServico:  String(c[CAMPOS.ordemServico] ?? ''),
    }))
  }

  /** Busca o CNPJ de uma empresa do CRM via requisitos (crm.requisite) */
  static async getCRMCompanyCnpj(companyId: number): Promise<string> {
    const details = await BitrixService.getCRMCompanyFullDetails(companyId)
    return details.cnpj
  }

  /**
   * Busca todos os dados de uma empresa do CRM: nome, telefone, e-mail, CNPJ,
   * endereço e contato.
   *
   * Ordem das fontes, da mais confiável para a menos:
   *   1. crm.company.get      — nome; raramente tem telefone/e-mail/endereço neste portal
   *   2. crm.requisite        — CNPJ (RQ_CNPJ, com RQ_INN de reserva) e IE (RQ_STATE_REG)
   *   3. crm.address          — endereço vinculado ao requisito
   *   4. crm.contact          — contato vinculado à empresa; costuma ser a única
   *                             fonte de telefone e e-mail aqui
   */
  static async getCRMCompanyFullDetails(companyId: number): Promise<{
    cnpj: string; name: string; email: string; phone: string;
    address: string; number: string; complement: string; neighborhood: string;
    city: string; state: string; zipCode: string; stateRegistration: string;
    contactName: string;
    /** Campos vindos da Receita que foram cortados no limite do Omie (rótulos). */
    cortadosDaReceita: string[];
  }> {
    const empty = { cnpj: '', name: '', email: '', phone: '', address: '', number: '',
      complement: '', neighborhood: '', city: '', state: '', zipCode: '',
      stateRegistration: '', contactName: '', cortadosDaReceita: [] as string[] }
    try {
      // 1. Dados básicos da empresa
      const cj: any = await bGet(`/crm.company.get.json?id=${companyId}`)
      const c = cj?.result ?? {}
      const name  = String(c.TITLE || '')
      let phone = Array.isArray(c.PHONE) ? String(c.PHONE[0]?.VALUE ?? '') : ''
      let email = Array.isArray(c.EMAIL) ? String(c.EMAIL[0]?.VALUE ?? '') : ''
      let address      = String(c.ADDRESS              || '')
      let complement   = String(c.ADDRESS_2            || '')
      let neighborhood = ''
      let city         = String(c.ADDRESS_CITY         || '')
      let state        = String(c.ADDRESS_REGION       || '').replace(/^.+\|/, '').trim()
      let zipCode      = String(c.ADDRESS_POSTAL_CODE  || '').replace(/\D/g, '')
      let number       = ''
      let cnpj         = ''
      let stateReg     = ''
      let contactName  = ''

      // 2. Requisito: CNPJ e inscrição estadual.
      // Neste portal o campo rotulado "CNPJ" na interface é RQ_VAT_ID (preset
      // "Pessoa jurídica", ID 1) — preenchido em ~95% dos requisitos. RQ_CNPJ e
      // RQ_INN existem no schema mas estão vazios; ficam como reserva.
      // O valor vem ora mascarado ("03.969.530/0001-30"), ora só com dígitos.
      const rj: any = await bPost('/crm.requisite.list.json', {
        filter: { ENTITY_TYPE_ID: 4, ENTITY_ID: companyId },
        select: ['ID', 'RQ_VAT_ID', 'RQ_CNPJ', 'RQ_INN', 'RQ_STATE_REG', 'RQ_KPP', 'RQ_CONTACT', 'RQ_PHONE', 'RQ_EMAIL'],
        order: { ID: 'ASC' },
      }).catch(() => ({}))
      const requisites: any[] = Array.isArray(rj?.result) ? rj.result : []
      let requisiteId: number | null = null
      for (const r of requisites) {
        if (requisiteId === null) requisiteId = Number(r.ID)
        const raw = String(r.RQ_VAT_ID || r.RQ_CNPJ || r.RQ_INN || '').replace(/\D/g, '')
        if (raw.length >= 12 && raw.length <= 14) {
          cnpj        = formatCNPJ(raw)
          requisiteId = Number(r.ID)
          stateReg    = String(r.RQ_STATE_REG || r.RQ_KPP || '')
          if (!contactName) contactName = String(r.RQ_CONTACT || '')
          if (!phone) phone = String(r.RQ_PHONE || '')
          if (!email) email = String(r.RQ_EMAIL || '')
          break
        }
        if (!stateReg) stateReg = String(r.RQ_STATE_REG || r.RQ_KPP || '')
        if (!contactName) contactName = String(r.RQ_CONTACT || '')
      }

      // 3. Endereço do requisito.
      // Atenção à semântica do Bitrix neste portal: PROVINCE é a UF, REGION é a
      // cidade e CITY costuma trazer o bairro. Quando CITY e REGION são iguais,
      // não há bairro cadastrado.
      // Em ~2/3 dos requisitos o endereço inteiro está como texto livre em
      // ADDRESS_2 ("R SO CANTO DO MANGUE, S/N, 57.950-000, ZONA RURAL, ..."),
      // sem logradouro, cidade nem CEP separados.
      let enderecoTextoLivre = false
      if (requisiteId) {
        const aj: any = await bPost('/crm.address.list.json', {
          filter: { ENTITY_TYPE_ID: 8, ENTITY_ID: requisiteId },
          select: ['ADDRESS_1', 'ADDRESS_2', 'CITY', 'REGION', 'PROVINCE', 'POSTAL_CODE'],
        }).catch(() => ({}))
        const addrs: any[] = Array.isArray(aj?.result) ? aj.result : []
        if (addrs.length > 0) {
          const a = addrs[0]
          if (a.ADDRESS_1) {
            const logradouro = String(a.ADDRESS_1).trim()
            // "R HUNGRIA 1100" → endereço "R HUNGRIA", número "1100"
            const m = logradouro.match(/^(.*?)[,\s]+(\d+[A-Za-z]?)$/)
            if (m) { address = m[1].trim(); number = m[2] } else { address = logradouro }
          }
          if (a.ADDRESS_2) {
            // Sem ADDRESS_1, o ADDRESS_2 não é complemento: é o endereço todo.
            // Vai para o logradouro, onde fica visível e editável.
            if (a.ADDRESS_1) complement = String(a.ADDRESS_2)
            else { address = String(a.ADDRESS_2).trim(); enderecoTextoLivre = true }
          }
          if (a.PROVINCE)    state      = String(a.PROVINCE).trim()
          if (a.REGION)      city       = String(a.REGION).trim()
          if (a.CITY && String(a.CITY).trim() !== String(a.REGION || '').trim()) {
            neighborhood = String(a.CITY).trim()
          }
          if (a.POSTAL_CODE) zipCode    = String(a.POSTAL_CODE).replace(/\D/g, '')
        }
      }

      // 3b. Endereço em texto livre ou incompleto: completa com a Receita pelo
      // CNPJ. No texto livre a Receita substitui o bloco inteiro; num endereço
      // estruturado só preenche o que faltar.
      //
      // O que vem da Receita não tem onde ser corrigido no Bitrix: corrigir o
      // texto livre do requisito não muda nada, porque ele é trocado de novo
      // pela Receita. Por isso o que passa do limite do Omie é cortado aqui
      // (Banco Pine: complemento da Receita com 68 de 60 caracteres). O que vem
      // do próprio Bitrix não é cortado: o alerta do card aponta para lá.
      const daReceita = new Set<'address' | 'number' | 'complement' | 'neighborhood' | 'city'>()
      if (cnpj && (enderecoTextoLivre || !address || !city || !state || !zipCode)) {
        const rf = await consultarCnpj(cnpj)
        if (rf.success && rf.address) {
          if (enderecoTextoLivre) {
            address      = rf.address
            number       = rf.number       || ''
            complement   = rf.complement   || ''
            daReceita.add('address').add('number').add('complement')
            if (rf.neighborhood) { neighborhood = rf.neighborhood; daReceita.add('neighborhood') }
            if (rf.city)         { city         = rf.city;         daReceita.add('city') }
            state        = rf.state        || state
            zipCode      = rf.zipCode      || zipCode
          } else {
            if (!address)      { address = rf.address; daReceita.add('address')
                                 if (!number) { number = rf.number || ''; daReceita.add('number') } }
            if (!complement)   { complement   = rf.complement   || ''; daReceita.add('complement') }
            if (!neighborhood) { neighborhood = rf.neighborhood || ''; daReceita.add('neighborhood') }
            if (!city)         { city         = rf.city         || ''; daReceita.add('city') }
            if (!state)        state        = rf.state        || ''
            if (!zipCode)      zipCode      = rf.zipCode      || ''
          }
        }
      }
      // 3c. Ainda sem cidade ou UF: a Receita não ajudou (cliente estrangeiro sem
      // CNPJ, ou CNPJ não achado). Tira o CEP do texto livre ("... - CEP:37504-088")
      // e completa pelo CEP. Foi o caso da GCI, de Itajubá.
      if (!city || !state) {
        const cepDoTexto = String(address).match(/\b(\d{5})-?(\d{3})\b/)
        const cep = zipCode.length === 8 ? zipCode : cepDoTexto ? `${cepDoTexto[1]}${cepDoTexto[2]}` : ''
        if (cep) {
          const pc = await consultarCep(cep)
          if (pc.success) {
            if (!city)  city  = pc.city ?? ''
            if (!state) state = pc.state ?? ''
            if (!zipCode) zipCode = cep
            if (!neighborhood) neighborhood = pc.neighborhood ?? ''
            // O texto livre inteiro não cabe no logradouro do Omie: fica a rua do
            // CEP e o número que vem logo depois da vírgula ("Av. Tiradentes, 251").
            if (enderecoTextoLivre && pc.street) {
              number  = String(address).match(/,\s*(\d+[A-Za-z]?)\b/)?.[1] ?? number
              address = pc.street
            }
          }
        }
      }

      const campos = { address, number, complement, neighborhood, city }
      const cortadosDaReceita: string[] = []
      for (const campo of daReceita) {
        const cortado = cortarNoLimite(campo, campos[campo])
        if (cortado !== campos[campo].trim()) {
          campos[campo] = cortado
          cortadosDaReceita.push(OMIE_LIMITES_EMPRESA.find(l => l.campo === campo)?.label ?? campo)
        }
      }
      ;({ address, number, complement, neighborhood, city } = campos)

      // 4. Contato vinculado — neste portal é onde telefone e e-mail realmente existem.
      // O vínculo vem de crm.company.contact.items.get, que lista todos os
      // contatos ligados à empresa. crm.contact.list com COMPANY_ID só acha quem
      // tem esta empresa como principal: um contato que já pertencia a outra
      // empresa e foi vinculado a esta ficava de fora (BRF Concórdia, 5199).
      if (!contactName || !phone || !email) {
        let ct: any = null
        const lj: any = await bGet(`/crm.company.contact.items.get.json?id=${companyId}`).catch(() => ({}))
        const vinculos: any[] = Array.isArray(lj?.result) ? lj.result : []
        const escolhido = [...vinculos].sort((a, b) =>
          (a.IS_PRIMARY === 'Y' ? 0 : 1) - (b.IS_PRIMARY === 'Y' ? 0 : 1)
          || Number(a.SORT ?? 0) - Number(b.SORT ?? 0)
          || Number(a.CONTACT_ID) - Number(b.CONTACT_ID))[0]
        if (escolhido?.CONTACT_ID) {
          const cj2: any = await bGet(`/crm.contact.get.json?id=${Number(escolhido.CONTACT_ID)}`).catch(() => ({}))
          ct = cj2?.result ?? null
        }
        if (!ct) {
          const ctj: any = await bPost('/crm.contact.list.json', {
            filter: { COMPANY_ID: companyId },
            select: ['ID', 'NAME', 'LAST_NAME', 'PHONE', 'EMAIL'],
            order: { ID: 'ASC' },
          }).catch(() => ({}))
          ct = Array.isArray(ctj?.result) ? ctj.result[0] ?? null : null
        }
        if (ct) {
          if (!contactName) {
            contactName = [ct.NAME, ct.LAST_NAME].map((x: any) => String(x || '').trim())
              .filter(Boolean).join(' ')
          }
          if (!phone && Array.isArray(ct.PHONE)) phone = String(ct.PHONE[0]?.VALUE ?? '')
          if (!email && Array.isArray(ct.EMAIL)) email = String(ct.EMAIL[0]?.VALUE ?? '')
        }
      }

      return { cnpj, name, email, phone, address, number, complement, neighborhood,
        city, state, zipCode, stateRegistration: stateReg, contactName, cortadosDaReceita }
    } catch (err) {
      console.error('Erro ao buscar dados completos da empresa CRM:', err)
      return empty
    }
  }

  // ─── Catálogo de Produtos ─────────────────────────────────────────────────────

  // Propriedades customizadas do catálogo CRM (portal Interatell).
  // IDs confirmados via crm.product.fields — se o portal mudar, é aqui que se ajusta.
  private static readonly PRODUCT_PROPS = {
    ncm:        'PROPERTY_175',
    cfop:       'PROPERTY_317',
    sku:        'PROPERTY_503',
    tipo:       'PROPERTY_321',  // lista: Hardware | Software | Licença | Serviço Interatell | Serviços de Terceiros
    origem:     'PROPERTY_323',  // lista: Nacional | Importado
    fornecedor: 'PROPERTY_327',  // lista de fornecedores
  } as const

  /**
   * "Tipo de Part Number" do Bitrix → natureza usada no formulário.
   *
   * Os valores da lista já vêm no formato "HDW - Hardware", com o código de três
   * letras na frente — é ele que o app passou a usar, para bater com o que está
   * cadastrado no catálogo e com o prefixo do SKU (CIS-HDW-0000). Os rótulos sem
   * prefixo continuam mapeados por causa de cadastros antigos.
   */
  private static readonly NATURE_BY_LABEL: Record<string, string> = {
    'hardware':              'HDW',
    'software':              'SFW',
    'licença':               'LIC',
    'licenca':               'LIC',
    'serviço interatell':    'SVI',
    'servico interatell':    'SVI',
    'serviços de terceiros': 'SVT',
    'servicos de terceiros': 'SVT',
  }

  /** "HDW - Hardware" → "HDW"; rótulo sem prefixo cai no de-para acima. */
  private static natureFromLabel(label: string): string | undefined {
    const l = String(label || '').trim()
    const prefixo = /^([A-Z]{3})\s*-\s*/.exec(l.toUpperCase())
    if (prefixo) return prefixo[1]
    return BitrixService.NATURE_BY_LABEL[l.toLowerCase()]
  }

  // Valores das propriedades de lista (ID numérico → rótulo). Uma chamada por processo.
  private static _productEnumCache: Map<string, Map<string, string>> | null = null

  private static async getProductEnums(): Promise<Map<string, Map<string, string>>> {
    if (BitrixService._productEnumCache) return BitrixService._productEnumCache
    const cache = new Map<string, Map<string, string>>()
    try {
      const j: any = await bPost('/crm.product.property.list.json', {})
      for (const prop of (Array.isArray(j?.result) ? j.result : [])) {
        const values = prop?.VALUES
        if (!values || typeof values !== 'object') continue
        const byId = new Map<string, string>()
        for (const v of Object.values<any>(values)) byId.set(String(v.ID), String(v.VALUE ?? ''))
        cache.set(`PROPERTY_${prop.ID}`, byId)
      }
    } catch (err) {
      console.error('Erro ao carregar valores das propriedades de produto:', err)
    }
    BitrixService._productEnumCache = cache
    return cache
  }

  /** Propriedade de produto vem como { valueId, value } ou null — extrai a string. */
  private static propValue(raw: any): string {
    if (raw == null) return ''
    if (typeof raw === 'object') return String(raw.value ?? '').trim()
    return String(raw).trim()
  }

  /**
   * Part number e descrição de um produto do catálogo.
   *
   * O padrão do catálogo é NAME = part number e DESCRIPTION = descrição, cada um
   * na sua variável. Os cadastros antigos, porém, guardam "PN / Descrição" junto
   * no NAME e deixam o DESCRIPTION vazio — nesses o texto é separado aqui, senão
   * o part number sai com a descrição colada dentro dele e o produto chega ao
   * Omie com o texto repetido.
   */
  private static splitCatalogName(name: string, description: string): { partnumber: string; description: string } {
    const nome = String(name || '').trim()
    const desc = String(description || '').trim()
    if (desc) return { partnumber: nome, description: desc }

    const sep = nome.indexOf(' / ')
    if (sep > 0) {
      return { partnumber: nome.slice(0, sep).trim(), description: nome.slice(sep + 3).trim() }
    }
    // Sem descrição em lugar nenhum, o part number responde pelos dois campos.
    return { partnumber: nome, description: nome }
  }

  /** DESCRIPTION vem com HTML do editor do Bitrix. */
  private static stripHtml(html: string): string {
    return html
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, ' ')
      .trim()
  }

  /**
   * Busca produtos no catálogo do Bitrix24.
   *
   * Procura em NAME, CODE, DESCRIPTION, SKU e SKU_old — o Bitrix não faz OR entre
   * campos num filtro só, então são chamadas paralelas deduplicadas por ID.
   *
   * Observação: catalog.product.list (Trade Catalog) não é usado porque o webhook
   * atual não tem o escopo `catalog` — responde insufficient_scope. Os produtos
   * acessíveis são os do Catálogo de Produtos do CRM.
   */
  static async searchCatalogProducts(query: string): Promise<Array<{
    id: number
    partnumber: string
    description: string
    code?: string
    sku?: string
    ncm?: string
    cfop?: string
    nature?: string
    origem?: string
    fornecedor?: string
  }>> {
    const q = query.trim()
    if (!q) return []

    const P = BitrixService.PRODUCT_PROPS
    const select = [
      'ID', 'NAME', 'CODE', 'XML_ID', 'DESCRIPTION', 'ACTIVE',
      P.ncm, P.cfop, P.sku, P.tipo, P.origem, P.fornecedor,
    ]

    // O SKU e filtrado no proprio Bitrix com '%PROPERTY_503' (verificado no
    // portal em 09/12/2026: '%PROPERTY_503': 'CLR-SVT' devolve so os 2 itens que
    // casam). Antes o SKU era casado em codigo sobre a primeira pagina sem
    // filtro, que so traz 50 dos 246 produtos: SKU de produto novo nao achava.
    const filters: Record<string, any>[] = [
      { '%NAME': q },
      { '%CODE': q },
      { '%DESCRIPTION': q },
      { [`%${P.sku}`]: q },
    ]

    try {
      const [enums, ...responses] = await Promise.all([
        BitrixService.getProductEnums(),
        ...filters.map(filter =>
          bPost('/crm.product.list.json', { select, filter, start: 0 })
            .catch(() => ({ result: [] as any[] })),
        ),
      ])

      // Dedupe por ID — o mesmo produto casa em mais de um filtro com frequência.
      const byId = new Map<string, any>()
      for (const r of responses as any[]) {
        for (const p of (Array.isArray(r?.result) ? r.result : [])) {
          if (p?.ID != null) byId.set(String(p.ID), p)
        }
      }

      // Busca tolerante: o filtro do Bitrix e substring exata, entao um hifen a
      // menos ou um espaco a mais ("PS-XDSA-CLD-ENTSINGL- SITE") nao acha nada.
      // Sem resultado, busca pelos maiores pedacos do texto e fica so com quem
      // casa ignorando tudo que nao e letra ou numero.
      const normaliza = (s: string) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
      const alvo = normaliza(q)
      if (byId.size === 0 && alvo.length >= 4) {
        const pedacos = [...new Set(q.split(/[^A-Za-z0-9]+/).filter(t => t.length >= 3))]
          .sort((a, b) => b.length - a.length)
          .slice(0, 3)
        const extras = await Promise.all(pedacos.flatMap(t => [
          bPost('/crm.product.list.json', { select, filter: { '%NAME': t }, start: 0 }),
          bPost('/crm.product.list.json', { select, filter: { [`%${P.sku}`]: t }, start: 0 }),
        ].map(pr => pr.catch(() => ({ result: [] as any[] })))))
        for (const r of extras as any[]) {
          for (const p of (Array.isArray(r?.result) ? r.result : [])) {
            if (p?.ID == null) continue
            const casa = normaliza(p.NAME).includes(alvo)
              || normaliza(BitrixService.propValue(p[P.sku])).includes(alvo)
            if (casa) byId.set(String(p.ID), p)
          }
        }
      }

      const labelOf = (propKey: string, raw: any): string => {
        const v = BitrixService.propValue(raw)
        if (!v) return ''
        return enums.get(propKey)?.get(v) ?? v
      }

      return Array.from(byId.values()).map((p: any) => {
        const tipoLabel = labelOf(P.tipo, p[P.tipo])
        const sku = BitrixService.propValue(p[P.sku])
        // NAME é o part number no catálogo (ex.: "C9200L-48T-4X-E") e DESCRIPTION
        // a descrição; CODE é só o slug gerado pelo Bitrix ("c9200l_48t_4x_e__1").
        const { partnumber, description } = BitrixService.splitCatalogName(
          String(p.NAME || ''), BitrixService.stripHtml(String(p.DESCRIPTION || '')),
        )

        return {
          id: Number(p.ID),
          partnumber,
          description,
          code: String(p.CODE || '').trim() || undefined,
          sku: sku || undefined,
          ncm: BitrixService.propValue(p[P.ncm]) || undefined,
          cfop: BitrixService.propValue(p[P.cfop]) || undefined,
          nature: BitrixService.natureFromLabel(tipoLabel) || undefined,
          origem: labelOf(P.origem, p[P.origem]) || undefined,
          fornecedor: labelOf(P.fornecedor, p[P.fornecedor]) || undefined,
        }
      })
    } catch (error) {
      console.error('Erro ao buscar produtos no catálogo:', error)
      return []
    }
  }

  /**
   * Lista o catalogo inteiro (sem filtro de busca) — usado no de-para com o
   * estoque do Omie. crm.product.list pagina de 50 em 50.
   */
  static async listCatalogProducts(): Promise<Array<{
    id: number; partnumber: string; description: string; sku?: string; ncm?: string
  }>> {
    const P = BitrixService.PRODUCT_PROPS
    const select = ['ID', 'NAME', 'DESCRIPTION', P.ncm, P.sku]
    const out: Array<{ id: number; partnumber: string; description: string; sku?: string; ncm?: string }> = []
    let start = 0
    try {
      while (true) {
        const j: any = await bPost('/crm.product.list.json', { select, start })
        const page: any[] = Array.isArray(j?.result) ? j.result : []
        for (const p of page) {
          out.push({
            id: Number(p.ID),
            ...BitrixService.splitCatalogName(
              String(p.NAME || ''), BitrixService.stripHtml(String(p.DESCRIPTION || '')),
            ),
            sku: BitrixService.propValue(p[P.sku]) || undefined,
            ncm: BitrixService.propValue(p[P.ncm]) || undefined,
          })
        }
        if (j?.next === undefined || j?.next === null || page.length < 50) break
        start = Number(j.next)
      }
    } catch (error) {
      console.error('Erro ao listar catalogo de produtos:', error)
    }
    return out
  }

  // ─── Listas do Bitrix24 ───────────────────────────────────────────────────────

  /**
   * Busca elementos de uma Lista do Bitrix24 (usado para condições de pagamento, famílias, etc.)
   * O listId deve ser configurado no painel Bitrix24 > Listas.
   */
  static async getListElements(listId: number | string): Promise<Array<{
    id: string; name: string; value?: string
  }>> {
    try {
      const j: any = await bPost('/lists.element.get.json', {
        IBLOCK_TYPE_ID: 'lists',
        IBLOCK_ID: listId,
        FILTER: { ACTIVE: 'Y' },
      })
      const items: any[] = Array.isArray(j.result) ? j.result : Object.values(j.result || {})
      return items.map((el: any) => ({
        id: String(el.ID || el.id || ''),
        name: String(el.NAME || el.name || ''),
        value: String(el.CODE || el.code || el.ID || el.id || ''),
      }))
    } catch (error) {
      console.error(`Erro ao buscar elementos da lista ${listId}:`, error)
      return []
    }
  }

  // ─── Condições de Pagamento (lista #67) ──────────────────────────────────────
  // Cada elemento tem: NAME = "A28 - Para 28 Dias", propriedade TIPO = "Compra" | "Venda"

  // Cache de IDs de propriedades por listId — evita o round-trip de field discovery em toda requisição
  private static _paymentFieldCache = new Map<number, { tipoPropId: string; codePropId: string }>()

  static async getPaymentConditions(listId: number, tipoFilter?: string): Promise<Array<{
    id: string; code: string; name: string; tipo: string
  }>> {
    try {
      // ── 1. Descobre IDs dos campos SEMPRE primeiro (necessário também para o seed) ──
      let { tipoPropId = '', codePropId = '' } = BitrixService._paymentFieldCache.get(listId) ?? {}

      if (!tipoPropId) {
        try {
          const fj: any = await bPost('/lists.field.get.json', {
            IBLOCK_TYPE_ID: 'lists', IBLOCK_ID: listId,
          })
          console.log(`[payment] lists.field.get lista ${listId}:`, JSON.stringify(fj))
          for (const [key, info] of Object.entries(fj as Record<string, any>)) {
            const m = key.match(/^PROPERTY_(\d+)$/)
            if (!m) continue
            const code = String((info as any).CODE || '').toUpperCase().trim()
            const name = String((info as any).NAME || '').toUpperCase().trim()
            if (['TIPO', 'TYPE'].includes(code) || name.includes('TIPO') || name.includes('TYPE'))
              tipoPropId = m[1]
            if (['ID', 'CODIGO', 'CÓDIGO', 'COD', 'CODE'].includes(code) || name === 'ID')
              codePropId = m[1]
          }
          BitrixService._paymentFieldCache.set(listId, { tipoPropId, codePropId })
        } catch (_) {}
      }

      // ── 2. Busca elementos sem filtro ACTIVE (evita listas com itens inativos) ──
      // Paginado: lists.element.get devolve no maximo 50 por pagina. Sem o laco,
      // condicoes alem da 50a somem silenciosamente e o rascunho que usa uma delas
      // reabre com o Select vazio.
      const items: any[] = []
      let start = 0
      while (true) {
        const j: any = await bPost('/lists.element.get.json', {
          IBLOCK_TYPE_ID: 'lists',
          IBLOCK_ID: listId,
          start,
        })
        const page: any[] = Array.isArray(j.result) ? j.result : Object.values(j.result || {})
        items.push(...page)
        if (!j.next || page.length < 50) break
        start = j.next
      }
      console.log(`[payment] lista ${listId}: ${items.length} itens, primeiro:`, JSON.stringify(items[0] ?? null))
      if (!items.length) return []

      // Extrai o valor de uma propriedade resiliente a todos os formatos do Bitrix24
      const rp = (el: any, propId: string): string => {
        const raw = el[`PROPERTY_${propId}`]
        if (!raw) return ''
        if (typeof raw === 'object' && !Array.isArray(raw)) {
          const first = Object.values(raw)[0] as any
          if (first && typeof first === 'object') {
            if (first.TEXT  !== undefined) return String(first.TEXT  ?? '')
            if (first.VALUE !== undefined) return String(first.VALUE ?? '')
          }
          return String(first ?? '')
        }
        if (Array.isArray(raw)) return String(raw[0] ?? '')
        return String(raw)
      }

      // Fallback: auto-detecta tipoPropId pelos valores "Compra"/"Venda"
      if (!tipoPropId) {
        const TIPO_VALUES = ['compra', 'venda', 'purchase', 'sale']
        for (const key of Object.keys(items[0])) {
          const m = key.match(/^PROPERTY_(\d+)$/)
          if (!m) continue
          const val = rp(items[0], m[1]).toLowerCase()
          if (TIPO_VALUES.includes(val)) { tipoPropId = m[1]; break }
        }
        BitrixService._paymentFieldCache.set(listId, { tipoPropId, codePropId })
      }

      const all = items.map(el => {
        const desc = String(el.NAME || '')
        let code = codePropId ? rp(el, codePropId).trim() : ''
        if (!code) {
          const fromName = desc.match(/^([A-Za-z0-9]{1,3})\s*-\s+/)
          if (fromName) code = fromName[1]
        }
        if (!code) {
          for (const key of Object.keys(el)) {
            const m = key.match(/^PROPERTY_(\d+)$/)
            if (!m) continue
            const val = rp(el, m[1]).trim()
            if (!val) continue
            const lower = val.toLowerCase()
            if (['compra', 'venda', 'purchase', 'sale'].includes(lower)) continue
            if (/^[A-Za-z0-9]{2,3}$/.test(val)) { code = val; break }
          }
        }
        const label = code && !desc.startsWith(code) ? `${code} - ${desc}` : desc
        return {
          id:   String(el.ID || ''),
          code,
          name: label,
          tipo: tipoPropId ? rp(el, tipoPropId) : '',
        }
      })

      return tipoFilter
        ? all.filter(e => e.tipo.toLowerCase() === tipoFilter.toLowerCase())
        : all
    } catch (error) {
      console.error(`Erro ao buscar condições da lista ${listId}:`, error)
      return []
    }
  }

  // ─── CRUD de condições de pagamento ──────────────────────────────────────────

  private static async _getPaymentFieldIds(listId: number): Promise<{ tipoPropId: string; codePropId: string }> {
    const cached = BitrixService._paymentFieldCache.get(listId)
    if (cached?.tipoPropId) return cached
    await BitrixService.getPaymentConditions(listId) // popula o cache como efeito colateral
    return BitrixService._paymentFieldCache.get(listId) ?? { tipoPropId: '', codePropId: '' }
  }

  static async addPaymentCondition(listId: number, desc: string, code: string, tipo: string): Promise<string> {
    const { tipoPropId, codePropId } = await BitrixService._getPaymentFieldIds(listId)
    const safeCode = `${tipo[0].toLowerCase()}${(code || desc).replace(/[^a-zA-Z0-9]/g, '')}${Date.now()}`

    const newId: any = await bPost('/lists.element.add.json', {
      IBLOCK_TYPE_ID: 'lists', IBLOCK_ID: listId,
      ELEMENT_CODE: safeCode,
      fields: { NAME: desc || code },
    })

    if (newId && (tipoPropId || codePropId)) {
      const props: Record<string, any> = { NAME: desc || code }
      if (codePropId && code) props[`PROPERTY_${codePropId}`] = code
      if (tipoPropId && tipo) props[`PROPERTY_${tipoPropId}`] = tipo
      try {
        await bPost('/lists.element.update.json', {
          IBLOCK_TYPE_ID: 'lists', IBLOCK_ID: listId,
          ELEMENT_ID: String(newId), fields: props,
        })
      } catch (_) {}
    }

    return String(newId)
  }

  static async updatePaymentCondition(listId: number, elementId: string, desc: string, code: string, tipo: string): Promise<void> {
    const { tipoPropId, codePropId } = await BitrixService._getPaymentFieldIds(listId)
    const fields: Record<string, any> = { NAME: desc || code }
    if (codePropId && code) fields[`PROPERTY_${codePropId}`] = code
    if (tipoPropId && tipo) fields[`PROPERTY_${tipoPropId}`] = tipo

    await bPost('/lists.element.update.json', {
      IBLOCK_TYPE_ID: 'lists', IBLOCK_ID: listId,
      ELEMENT_ID: elementId, fields,
    })
  }

  static async deletePaymentCondition(listId: number, elementId: string): Promise<void> {
    await bPost('/lists.element.delete.json', {
      IBLOCK_TYPE_ID: 'lists', IBLOCK_ID: listId,
      ELEMENT_ID: elementId,
    })
  }

  // ─── Lista de Famílias (lista #65) ───────────────────────────────────────────
  // Cada elemento tem: NAME = "Marca - Tipo - CodigoOmie", propriedade LOCAL = "Barueri" | "Espirito Santo"

  static async getFamilyList(listId: number | string): Promise<Array<{
    id: string;
    name: string;
    omieCode: string;   // codigo_familia para o Omie (número extraído do NAME)
    location: string;   // 'barueri' | 'es' — em lowercase para comparação fácil
  }>> {
    // 1) Descobre IDs das propriedades via lists.field.get
    let localPropId = ''
    // Rótulos do campo de localidade quando ele é lista (TYPE "L"): o elemento
    // guarda o ID do item da lista, não o texto.
    let rotulosLocal: Record<string, string> = {}
    try {
      const fj: any = await bPost('/lists.field.get.json', {
        IBLOCK_TYPE_ID: 'lists',
        IBLOCK_ID: listId,
      })
      // O corpo vem em .result; iterar o envelope não achava PROPERTY_N nenhum,
      // e sem localPropId a localidade saía vazia e o filtro por filial ficava
      // desligado — as famílias das duas filiais apareciam sempre.
      const fields: Record<string, any> = fj?.result ?? {}
      for (const [key, info] of Object.entries(fields)) {
        const propMatch = key.match(/^PROPERTY_(\d+)$/)
        if (!propMatch) continue
        const code = String((info as any).CODE || '').toUpperCase().trim()
        // Aceita variações comuns do nome do campo de localidade
        if (['LOCAL', 'LOCALIDADE', 'REGIAO', 'REGIÃO', 'ESTADO', 'LOCALIZACAO'].includes(code)) {
          localPropId = propMatch[1]
          const dv = (info as any)?.DISPLAY_VALUES_FORM
          if (dv && typeof dv === 'object') {
            rotulosLocal = Object.fromEntries(
              Object.entries(dv).map(([id, label]) => [String(id), String(label)]),
            )
          }
        }
      }
    } catch { /* segue sem filtro de local */ }

    const select = ['ID', 'NAME']
    if (localPropId) select.push(`PROPERTY_${localPropId}`)

    // 2) Busca elementos
    const j: any = await bPost('/lists.element.get.json', {
      IBLOCK_TYPE_ID: 'lists',
      IBLOCK_ID: listId,
      FILTER: { ACTIVE: 'Y' },
      SELECT: select,
    })
    const items: any[] = Array.isArray(j.result) ? j.result : Object.values(j.result || {})

    // Helper: lê valor de uma PROPERTY_N
    const readProp = (el: any, propId: string): string => {
      const raw = el[`PROPERTY_${propId}`]
      if (!raw) return ''
      if (typeof raw === 'object' && !Array.isArray(raw)) {
        const first = Object.values(raw)[0] as any
        const val = first?.VALUE ?? first
        if (val && typeof val === 'object') return String(val.TEXT ?? val.VALUE ?? '')
        return String(val ?? '')
      }
      if (Array.isArray(raw)) return String(raw[0] ?? '')
      return String(raw)
    }

    return items.map(el => {
      const fullName = String(el.NAME || '')

      // Extrai codigo_omie: último segmento numérico do NAME ("Aruba - Hardware - 2081927710" → "2081927710")
      const parts = fullName.split(' - ')
      const lastPart = parts[parts.length - 1]?.trim() ?? ''
      const omieCode = /^\d+$/.test(lastPart) ? lastPart : ''

      // Nome limpo: sem o código (ex: "Aruba - Hardware")
      const displayName = omieCode ? parts.slice(0, -1).join(' - ').trim() : fullName

      // Localidade: "263" → "BARUERI", "265" → "ESPIRITO SANTO". Quem não for
      // item de lista segue com o próprio texto.
      const bruto = localPropId ? readProp(el, localPropId) : ''
      const location = (rotulosLocal[bruto] ?? bruto).toLowerCase()

      return {
        id:       String(el.ID || ''),
        name:     displayName || fullName,
        omieCode,
        location,
      }
    })
  }

  // ─── Gestão de Fornecedores — Lista Bitrix24 #61 ─────────────────────────────
  // Bitrix24 Universal Lists requer SELECT por ID numérico (PROPERTY_329),
  // não por código (PROPERTY_CNPJ). Mapa fixo obtido via lists.field.get.

  /** ID numérico → código da propriedade para lista #61 */
  private static readonly SUPPLIER_PROP_IDS: Record<string, string> = {
    '329': 'CNPJ', '331': 'IE',    '333': 'EMAIL',  '335': 'CONTATO',
    '339': 'TELEFONE2', '341': 'TELEFONE1',
    '343': 'ENDERECO',  '345': 'NUMERO', '347': 'COMPLEMENTO',
    '349': 'BAIRRO',    '351': 'CIDADE', '353': 'ESTADO',
    '355': 'CEP',       '357': 'ENDERECO_COMPLETO',
  }

  /** Extrai valor de PROPERTY_{id} vindo da resposta do lists.element.get */
  private static _readProp(el: any, code: string): string {
    const idEntry = Object.entries(BitrixService.SUPPLIER_PROP_IDS).find(([, c]) => c === code)
    const keys = idEntry ? [`PROPERTY_${idEntry[0]}`, `PROPERTY_${code}`] : [`PROPERTY_${code}`]
    for (const key of keys) {
      const raw = el[key]
      if (raw == null || raw === '') continue
      const extracted = BitrixService._extractPropValue(raw)
      if (extracted) return extracted
    }
    return ''
  }

  /** Extrai o valor textual de qualquer formato de propriedade Bitrix24 */
  private static _extractPropValue(raw: any): string {
    if (typeof raw === 'string' || typeof raw === 'number') return String(raw)
    if (Array.isArray(raw)) return BitrixService._extractPropValue(raw[0])
    if (typeof raw === 'object' && raw !== null) {
      // Formato HTML: { TYPE: "HTML", TEXT: "valor" }
      if (raw.TEXT !== undefined) return String(raw.TEXT)
      if (raw.VALUE !== undefined) return BitrixService._extractPropValue(raw.VALUE)
      // Formato numérico/string com chave interna: { "192199": "valor" } ou { "192199": { TEXT: "..." } }
      const first = Object.values(raw)[0]
      if (first != null) return BitrixService._extractPropValue(first)
    }
    return ''
  }

  /** Constrói o valor de escrita de uma propriedade */
  private static _writeProp(value: string | undefined): any {
    if (!value) return ''
    return { n0: { VALUE: value } }
  }

  /**
   * Retorna todos os fornecedores da lista (paginação automática).
   * Usa SELECT com PROPERTY_CODE — sem precisar de lists.field.get.
   */
  static async getSuppliers(listId: number | string = 61): Promise<BitrixSupplier[]> {
    const select = [
      'ID', 'NAME',
      ...Object.keys(BitrixService.SUPPLIER_PROP_IDS).map(id => `PROPERTY_${id}`),
    ]
    const all: BitrixSupplier[] = []
    let start = 0

    while (true) {
      const j: any = await bPost('/lists.element.get.json', {
        IBLOCK_TYPE_ID: 'lists',
        IBLOCK_ID: listId,
        FILTER: { ACTIVE: 'Y' },
        SELECT: select,
        start,
      })

      const items: any[] = Array.isArray(j.result)
        ? j.result
        : Object.values(j.result || {})

      for (const el of items) {
        const g = (code: string) => BitrixService._readProp(el, code)
        all.push({
          id:               String(el.ID || ''),
          name:             String(el.NAME || ''),
          cnpj:             parseStoredCNPJ(g('CNPJ')),
          ie:               g('IE'),
          email:            g('EMAIL'),
          contato:          g('CONTATO'),
          telefone1:        g('TELEFONE1'),
          telefone2:        g('TELEFONE2'),
          endereco:         g('ENDERECO'),
          numero:           g('NUMERO'),
          complemento:      g('COMPLEMENTO'),
          bairro:           g('BAIRRO'),
          cidade:           g('CIDADE'),
          estado:           g('ESTADO'),
          cep:              g('CEP'),
          enderecoCompleto: g('ENDERECO_COMPLETO'),
        })
      }

      if (!j.next || items.length < 50) break
      start = j.next
    }

    return all
  }

  /**
   * Campos de escrita da lista #61, pelo ID numérico da propriedade e com o
   * valor direto, como a lista aceita (o formato por código não grava).
   * Campo do tipo Número (CNPJ, IE, telefones, número, CEP) vai só com dígitos.
   */
  private static _camposFornecedor(data: Partial<Omit<BitrixSupplier, 'id'>>): Record<string, any> {
    const NUMERICOS = new Set(['CNPJ', 'IE', 'TELEFONE1', 'TELEFONE2', 'NUMERO', 'CEP'])
    const porCodigo: Record<string, string | undefined> = {
      CNPJ: data.cnpj, IE: data.ie, EMAIL: data.email, CONTATO: data.contato,
      TELEFONE1: data.telefone1, TELEFONE2: data.telefone2, ENDERECO: data.endereco,
      NUMERO: data.numero, COMPLEMENTO: data.complemento, BAIRRO: data.bairro,
      CIDADE: data.cidade, ESTADO: data.estado, CEP: data.cep, ENDERECO_COMPLETO: data.enderecoCompleto,
    }
    const fields: Record<string, any> = {}
    if (data.name !== undefined) fields.NAME = String(data.name ?? '').trim()
    for (const [id, codigo] of Object.entries(BitrixService.SUPPLIER_PROP_IDS)) {
      const bruto = porCodigo[codigo]
      if (bruto === undefined) continue
      const texto = String(bruto ?? '').trim()
      fields[`PROPERTY_${id}`] = NUMERICOS.has(codigo) ? texto.replace(/\D/g, '') : texto
    }
    return fields
  }

  /** Cria fornecedor na lista #61. Retorna o ID do elemento criado. */
  static async createSupplier(
    data: Omit<BitrixSupplier, 'id'>,
    listId: number | string = 61
  ): Promise<string> {
    const elementCode = data.cnpj.replace(/\D/g, '') || String(Date.now())
    const j: any = await bPost('/lists.element.add.json', {
      IBLOCK_TYPE_ID: 'lists',
      IBLOCK_ID: listId,
      ELEMENT_CODE: elementCode,
      fields: BitrixService._camposFornecedor(data),
    })
    if (j?.error) throw new Error(j.error_description || j.error)
    return String(j.result || '')
  }

  /** Atualiza fornecedor na lista #61. A tela manda sempre o cadastro completo. */
  static async updateSupplier(
    elementId: string,
    data: Omit<BitrixSupplier, 'id'>,
    listId: number | string = 61
  ): Promise<void> {
    const j: any = await bPost('/lists.element.update.json', {
      IBLOCK_TYPE_ID: 'lists',
      IBLOCK_ID: listId,
      ELEMENT_ID: elementId,
      fields: BitrixService._camposFornecedor(data),
    })
    if (j?.error) throw new Error(j.error_description || j.error)
  }

  /** Remove fornecedor da lista. */
  static async deleteSupplier(
    elementId: string,
    listId: number | string = 61
  ): Promise<void> {
    await bPost('/lists.element.delete.json', {
      IBLOCK_TYPE_ID: 'lists',
      IBLOCK_ID: listId,
      ELEMENT_ID: elementId,
    })
  }

  /**
   * Retorna clientes da lista #63 com descoberta dinâmica dos IDs de propriedade.
   * Funciona para qualquer lista com os mesmos FIELD_NAME/CODE que a lista de fornecedores.
   */
  static async getClients(listId: number | string = 63): Promise<BitrixSupplier[]> {
    // 1. Descobre IDs numéricos das propriedades desta lista
    const fj: any = await bPost('/lists.field.get.json', {
      IBLOCK_TYPE_ID: 'lists',
      IBLOCK_ID: listId,
    }).catch(() => ({}))

    const fields: Record<string, any> = fj?.result ?? {}
    const codeToId: Record<string, string> = {}
    for (const [fieldKey, field] of Object.entries(fields)) {
      const match = fieldKey.match(/^PROPERTY_(\d+)$/)
      if (!match) continue
      const code = String((field as any).FIELD_NAME || (field as any).CODE || '').toUpperCase()
      if (code) codeToId[code] = match[1]
    }

    const KNOWN_CODES = ['CNPJ','IE','EMAIL','CONTATO','TELEFONE1','TELEFONE2',
      'ENDERECO','NUMERO','COMPLEMENTO','BAIRRO','CIDADE','ESTADO','CEP','ENDERECO_COMPLETO']
    const selectProps = KNOWN_CODES.filter(c => codeToId[c]).map(c => `PROPERTY_${codeToId[c]}`)
    const select = ['ID', 'NAME', ...selectProps]

    // 2. Busca elementos com paginação
    const all: BitrixSupplier[] = []
    let start = 0
    while (true) {
      const j: any = await bPost('/lists.element.get.json', {
        IBLOCK_TYPE_ID: 'lists',
        IBLOCK_ID: listId,
        FILTER: { ACTIVE: 'Y' },
        SELECT: select,
        start,
      })
      const items: any[] = Array.isArray(j.result) ? j.result : Object.values(j.result || {})
      for (const el of items) {
        const g = (code: string): string => {
          const propId = codeToId[code]
          if (!propId) return ''
          return BitrixService._extractPropValue(el[`PROPERTY_${propId}`])
        }
        all.push({
          id: String(el.ID || ''), name: String(el.NAME || ''),
          cnpj: parseStoredCNPJ(g('CNPJ')), ie: g('IE'), email: g('EMAIL'), contato: g('CONTATO'),
          telefone1: g('TELEFONE1'), telefone2: g('TELEFONE2'),
          endereco: g('ENDERECO'), numero: g('NUMERO'), complemento: g('COMPLEMENTO'),
          bairro: g('BAIRRO'), cidade: g('CIDADE'), estado: g('ESTADO'),
          cep: g('CEP'), enderecoCompleto: g('ENDERECO_COMPLETO'),
        })
      }
      if (!j.next || items.length < 50) break
      start = j.next
    }
    return all
  }

  /** Cria cliente na lista #63 usando descoberta dinâmica dos IDs de propriedade. */
  static async createClient(
    data: Omit<BitrixSupplier, 'id'>,
    listId: number | string = 63
  ): Promise<string> {
    // Descobre IDs numéricos das propriedades desta lista (igual ao getClients)
    const fj: any = await bPost('/lists.field.get.json', {
      IBLOCK_TYPE_ID: 'lists',
      IBLOCK_ID: listId,
    }).catch(() => ({}))

    const fieldDefs: Record<string, any> = fj?.result ?? {}
    const codeToId: Record<string, string> = {}
    for (const [fieldKey, field] of Object.entries(fieldDefs)) {
      const match = fieldKey.match(/^PROPERTY_(\d+)$/)
      if (!match) continue
      const code = String((field as any).FIELD_NAME || (field as any).CODE || '').toUpperCase()
      if (code) codeToId[code] = match[1]
    }

    const p = BitrixService._writeProp
    const elementCode = data.cnpj.replace(/\D/g, '') || String(Date.now())

    // Monta fields usando IDs numéricos quando disponíveis, senão tenta pelo nome
    const prop = (code: string, value: any) => {
      const id = codeToId[code]
      const key = id ? `PROPERTY_${id}` : `PROPERTY_${code}`
      return { [key]: p(value) }
    }

    const fields = {
      NAME: data.name,
      ...prop('CNPJ', data.cnpj),
      ...prop('IE', data.ie),
      ...prop('EMAIL', data.email),
      ...prop('CONTATO', data.contato),
      ...prop('TELEFONE1', data.telefone1),
      ...prop('TELEFONE2', data.telefone2),
      ...prop('ENDERECO', data.endereco),
      ...prop('NUMERO', data.numero),
      ...prop('COMPLEMENTO', data.complemento),
      ...prop('BAIRRO', data.bairro),
      ...prop('CIDADE', data.cidade),
      ...prop('ESTADO', data.estado),
      ...prop('CEP', data.cep),
      ...prop('ENDERECO_COMPLETO', data.enderecoCompleto),
    }

    const j: any = await bPost('/lists.element.add.json', {
      IBLOCK_TYPE_ID: 'lists',
      IBLOCK_ID: listId,
      ELEMENT_CODE: elementCode,
      fields,
    })

    return String(j.result || '')
  }

  /**
   * Lista todos os itens de inside sales de uma etapa específica (sem banco de dados)
   */
  static async getItemsByStage(stageId: string): Promise<{ items: BitrixInsideSalesItem[]; total: number }> {
    try {
      const j: any = await bPost('/crm.item.list.json', {
        entityTypeId: ENTITY_TYPE_ID,
        filter: {
          categoryId: PIPELINE_CATEGORY_ID,
          '=stageId': stageId,
        },
        select: ['id', 'title', 'xmlId', 'stageId', 'categoryId', 'createdTime', 'updatedTime', 'companyId'],
        order: { id: 'desc' },
        start: 0,
      });

      const raw: any[] = Array.isArray(j.result) ? j.result : (j.result?.items || []);
      const total: number = typeof j.total === 'number' ? j.total : raw.length;

      // Mapeia para BitrixInsideSalesItem
      const items: BitrixInsideSalesItem[] = raw.map(r => ({
        id:          Number(r.id ?? r.ID),
        title:       String(r.title ?? r.TITLE ?? ''),
        xmlId:       r.xmlId ?? r.XML_ID,
        stageId:     String(r.stageId ?? r.STAGE_ID ?? ''),
        categoryId:  r.categoryId ? Number(r.categoryId) : undefined,
        createdTime: r.createdTime ?? r.DATE_CREATE,
        updatedTime: r.updatedTime ?? r.DATE_MODIFY,
        companyId:   r.companyId ? Number(r.companyId) : undefined,
      }))

      // Batch lookup de nomes de empresa para todos os companyIds únicos
      const ids = [...new Set(items.map(i => i.companyId).filter(Boolean))] as number[]
      if (ids.length > 0) {
        try {
          const cj: any = await bPost('/crm.company.list.json', {
            filter: { 'ID': ids },
            select: ['ID', 'TITLE'],
            start: 0,
          })
          const companies: any[] = Array.isArray(cj.result) ? cj.result : []
          const nameMap = new Map(companies.map((c: any) => [Number(c.ID), String(c.TITLE || '')]))
          items.forEach(item => {
            if (item.companyId) item.companyName = nameMap.get(item.companyId) || undefined
          })
        } catch {
          // batch falhou: segue sem nomes
        }
      }

      return { items, total };
    } catch (error) {
      console.error('Erro ao buscar itens por etapa:', error);
      return { items: [], total: 0 };
    }
  }

  /**
   * Nome da etapa
   */
  static async getStageName(stageId: string): Promise<string> {
    try {
      const stages = await this.getStages();
      const stage = stages.find(s => s.STATUS_ID === stageId);
      return stage?.NAME || 'Etapa desconhecida';
    } catch (error) {
      console.error('Erro ao buscar nome da etapa:', error);
      return 'Etapa desconhecida';
    }
  }
}
export interface BitrixDealInfo {
  margin: number | null       // Margem % (UF_CRM_1652129369867) ou recalculada
  assignedById: string | null // responsável do negócio = AM
  title: string | null        // nome do projeto
}

/**
 * Dados do negócio no funil COMERCIAL (crm.deal), a partir do ID em cNumCtr = "ano.ID".
 * Margem gravada pelo BP "bp-49" (UF_CRM_1652129369867); se vazia, recalcula por
 * ((venda−custo)×0,415)/venda×100. Responsável (ASSIGNED_BY_ID) é a fonte do AM.
 */
export async function getBitrixDealInfoById(dealId: number): Promise<BitrixDealInfo | null> {
  try {
    const j: any = await bGet(`/crm.deal.get.json?id=${dealId}`)
    const d = j?.result
    if (!d) return null
    let margin: number | null = null
    const direct = Number(String(d.UF_CRM_1652129369867 ?? '').replace(',', '.'))
    if (Number.isFinite(direct) && direct !== 0) margin = direct
    else {
      const opp = Number(String(d.OPPORTUNITY ?? '').split('|')[0])
      const cost = Number(String(d.UF_CRM_1652129349632 ?? '').split('|')[0])
      if (opp > 0 && Number.isFinite(cost)) margin = ((opp - cost) * 0.415) / opp * 100
    }
    return {
      margin,
      assignedById: d.ASSIGNED_BY_ID ? String(d.ASSIGNED_BY_ID) : null,
      title: d.TITLE ? String(d.TITLE) : null,
    }
  } catch {
    return null
  }
}

/** Nome completo de um usuário Bitrix (para nomear o AM responsável). */
export async function getBitrixUserName(userId: string | number): Promise<string | null> {
  try {
    const j: any = await bGet(`/user.get.json?ID=${encodeURIComponent(String(userId))}`)
    const u = Array.isArray(j?.result) ? j.result[0] : j?.result
    if (!u) return null
    const name = [u.NAME, u.LAST_NAME].filter(Boolean).join(' ').trim()
    return name || u.EMAIL || null
  } catch {
    return null
  }
}

/** Extrai o ID do negócio Bitrix a partir do código "ano.ID" (ex.: "2024.7257" → 7257). */
export function parseNumCtrDealId(numCtr: string | null | undefined): number | null {
  const m = /^\s*\d{4}\.(\d+)\s*$/.exec(String(numCtr ?? ''))
  return m ? Number(m[1]) : null
}
