"use client"

import { useEffect, useState } from "react"
import { Loader2, Globe } from "lucide-react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { listarClientesExteriorAction } from "@/lib/actions"
import { cnpjVazioOuZerado, ehEstrangeiro } from "@/lib/dados-obrigatorios"

type Filial = "barueri" | "es"
type ClienteExterior = { filial: Filial; codigo: number; razao: string; codigoPais: string }

const NOME_FILIAL: Record<Filial, string> = { barueri: "Barueri", es: "ES" }

/**
 * Cliente estrangeiro: não tem CNPJ, e o envio ao Omie acharia outro cadastro
 * pelo CNPJ zerado. Aqui se marca o cliente como estrangeiro e se escolhe o
 * cadastro "EX" que já existe no Omie; o envio usa esse código direto.
 *
 * `filiais` são as filiais que faturam este cliente no card. O cadastro escolhido
 * precisa existir na conta Omie dessa filial.
 */
export function ClienteEstrangeiroBar({
  customer, filiais, onChange,
}: {
  customer: any
  filiais: Filial[]
  onChange: (patch: { estrangeiro: boolean; clienteOmieExterior?: ClienteExterior }) => void
}) {
  const marcado = ehEstrangeiro(customer)
  const escolhido: ClienteExterior | undefined = customer?.clienteOmieExterior
  const [lista, setLista] = useState<ClienteExterior[] | null>(null)
  const [carregando, setCarregando] = useState(false)
  const [erro, setErro] = useState("")

  useEffect(() => {
    if (!marcado || lista || carregando || erro) return
    setCarregando(true)
    listarClientesExteriorAction()
      .then(r => {
        if (r.success) setLista(r.clientes as ClienteExterior[])
        else setErro(r.error || "Não foi possível ler o Omie.")
      })
      .catch(e => setErro(String(e?.message ?? e)))
      .finally(() => setCarregando(false))
  }, [marcado, lista, carregando, erro])

  // Sem CNPJ e sem marcar estrangeiro: só mostra o atalho quando o CNPJ é vazio
  // ou zerado, que é quando ele faz sentido.
  if (!marcado && !cnpjVazioOuZerado(customer?.cnpj)) return null

  const daFilial = (lista ?? []).filter(c => !filiais.length || filiais.includes(c.filial))
  const valor = escolhido ? `${escolhido.filial}:${escolhido.codigo}` : ""
  const foraDaFilial = escolhido && filiais.length > 0 && !filiais.includes(escolhido.filial)

  return (
    <div className="px-4 py-2.5 border-b border-amber-100 bg-amber-50/60 space-y-1.5">
      <label className="flex items-center gap-2 text-[11px] font-semibold uppercase text-amber-800 cursor-pointer">
        <input
          type="checkbox"
          checked={marcado}
          onChange={e => onChange(e.target.checked
            ? { estrangeiro: true, clienteOmieExterior: escolhido }
            : { estrangeiro: false, clienteOmieExterior: undefined })}
        />
        <Globe className="w-3.5 h-3.5" /> Cliente estrangeiro (sem CNPJ)
      </label>

      {!marcado && (
        <p className="text-[11px] text-amber-800">
          CNPJ vazio ou zerado. Se o cliente é de fora do Brasil, marque acima e escolha o cadastro dele no Omie.
        </p>
      )}

      {marcado && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[11px] font-semibold uppercase text-gray-500 shrink-0">Cadastro no Omie</span>
          {carregando ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-gray-500">
              <Loader2 className="w-3 h-3 animate-spin" /> Lendo estrangeiros do Omie...
            </span>
          ) : (
            <Select
              value={valor}
              onValueChange={v => {
                const c = (lista ?? []).find(x => `${x.filial}:${x.codigo}` === v)
                if (c) onChange({ estrangeiro: true, clienteOmieExterior: c })
              }}
            >
              <SelectTrigger className="h-7 text-xs max-w-sm bg-white">
                <SelectValue placeholder="Escolha o cliente estrangeiro" />
              </SelectTrigger>
              <SelectContent>
                {daFilial.map(c => (
                  <SelectItem key={`${c.filial}:${c.codigo}`} value={`${c.filial}:${c.codigo}`} className="text-xs">
                    {c.razao} · {NOME_FILIAL[c.filial]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {erro && <span className="text-[11px] text-red-600">{erro}</span>}
          {lista && !daFilial.length && (
            <span className="text-[11px] text-red-600">
              Nenhum estrangeiro cadastrado no Omie desta filial. Cadastre no Omie (estado "EX - Exterior") e recarregue a página.
            </span>
          )}
        </div>
      )}

      {marcado && foraDaFilial && (
        <p className="text-[11px] text-red-600">
          Este cadastro é da filial {NOME_FILIAL[escolhido!.filial]}, mas o cliente fatura por {filiais.map(f => NOME_FILIAL[f]).join(" e ")}.
        </p>
      )}
      {marcado && (
        <p className="text-[11px] text-gray-500">
          Cidade e UF do card são a cidade da prestação na OS.
        </p>
      )}
    </div>
  )
}
