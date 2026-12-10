"use client"

// かんたん発注: ① 仕入先を押す → ② 中身を確かめる → ③ 印刷してFAX → 「発注済にする」。
// まだ送っていない発注書（下書き・未送付）だけを扱う。
import { useEffect, useState } from "react"
import Link from "next/link"
import { supabase, fetchAllData } from "@/lib/supabase"
import { rememberDefaultSupplier } from "@/lib/po-pool"
import { logOp } from "@/lib/op-log"
import { parseDbDate } from "@/lib/invoice"
import SupplierSearchSelect from "../_components/SupplierSearchSelect"

type PO = { id: string; po_number: string | null; supplier_id: string | null; status: string; ordered_at?: string | null }
type Line = { id: string; purchase_order_id: string; product_id: string | null; product_name: string | null; quantity: number; note: string | null }
type Supplier = { id: string; name: string; maker_name: string | null }

const NOT_SENT = ["下書き", "未送付"]
const SENT = ["発注済", "発注済み", "部分入荷"]   // 送って、届くのを待っているもの

export default function EasyPurchasePage() {
  const [pos, setPos] = useState<PO[]>([])
  const [lines, setLines] = useState<Line[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [loading, setLoading] = useState(true)
  const [poId, setPoId] = useState("")
  const [busy, setBusy] = useState(false)
  const [printed, setPrinted] = useState(false)
  const [done, setDone] = useState("")
  const [tab, setTab] = useState<"todo" | "sent">("todo")

  async function load() {
    const [p, s] = await Promise.all([
      supabase.from("purchase_orders").select("id,po_number,supplier_id,status,ordered_at").in("status", [...NOT_SENT, ...SENT]).order("ordered_at", { ascending: false }).limit(300),
      supabase.from("suppliers").select("id,name,maker_name").order("name").limit(50000),
    ])
    const list = (p.data as PO[]) || []
    const { data: l } = list.length
      ? await fetchAllData("purchase_order_items", "id,purchase_order_id,product_id,product_name,quantity,note", (q: any) => q.in("purchase_order_id", list.map(x => x.id)))
      : { data: [] }
    setPos(list)
    setLines((l as Line[]) || [])
    setSuppliers((s.data as Supplier[]) || [])
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  const name = (p: PO) => suppliers.find(s => s.id === p.supplier_id)?.name || "仕入先が決まっていません"
  const all = pos.map(p => ({ po: p, lines: lines.filter(l => l.purchase_order_id === p.id) })).filter(g => g.lines.length > 0)
  const todo = all.filter(g => NOT_SENT.includes(g.po.status))
  const sent = all.filter(g => SENT.includes(g.po.status))
  const cards = tab === "todo" ? todo : sent
  const current = todo.find(g => g.po.id === poId) || null

  async function chooseSupplier(id: string) {
    if (!current) return
    const { error } = await supabase.from("purchase_orders").update({ supplier_id: id || null }).eq("id", current.po.id)
    if (error) { alert("仕入先を保存できませんでした: " + error.message); return }
    if (id) await rememberDefaultSupplier(current.lines.map(l => l.product_id), id)
    setPrinted(false)
    await load()
  }

  async function setQty(l: Line, n: number) {
    const v = Math.max(1, Math.floor(n) || 1)
    if (v === Number(l.quantity)) return
    setLines(ls => ls.map(x => x.id === l.id ? { ...x, quantity: v } : x))
    const { error } = await supabase.from("purchase_order_items").update({ quantity: v }).eq("id", l.id)
    if (error) { alert("数を保存できませんでした: " + error.message); await load() }
    setPrinted(false)   // 数を直したら、もう一度印刷してもらう
  }

  async function markOrdered() {
    if (!current || busy) return
    if (!confirm(`${name(current.po)}\n\n発注書を仕入先に送りましたか？「OK」を押すと「発注済」になります。`)) return
    setBusy(true)
    const now = new Date().toISOString()
    const label = name(current.po)
    const { error } = await supabase.from("purchase_orders").update({ status: "発注済", ordered_at: now }).eq("id", current.po.id)
    if (error) { alert("更新できませんでした: " + error.message); setBusy(false); return }
    await supabase.from("purchase_orders").update({ sent_method: "FAX", sent_at: now }).eq("id", current.po.id)
    await logOp("発注書の状態を変更", { entity: "purchase_order", id: current.po.id, detail: { po_number: current.po.po_number, from: current.po.status, to: "発注済" } })
    setDone(label)
    setPoId("")
    await load()
    setBusy(false)
    window.scrollTo(0, 0)
  }

  if (loading) return <p className="text-gray-400 text-center py-12 text-lg">読み込み中…</p>

  const big = "w-full text-xl font-bold rounded-xl py-5 px-4"
  return (
    <div className="max-w-2xl mx-auto space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h1 className="text-2xl font-extrabold text-gray-900">📠 かんたん発注</h1>
        <Link href="/admin/purchase-orders" className="shrink-0 text-base font-bold px-4 py-3 rounded-xl border-2 border-gray-300 bg-white text-gray-700 hover:bg-gray-50">✕ かんたん画面をやめる</Link>
      </div>
      <p className="text-base text-gray-600">① 仕入先を押す → ② 中身を確かめる → ③ 印刷して送る</p>

      {done && (
        <div className="bg-emerald-50 rounded-xl p-4 space-y-2" style={{ border: "3px solid #10b981" }}>
          <p className="text-xl font-bold text-emerald-900">✅ {done} を「発注済」にしました</p>
          <p className="text-base">商品が届いたら「かんたん入荷」で受け取ってください。</p>
          <button onClick={() => setDone("")} className="text-base underline text-gray-600">閉じる</button>
        </div>
      )}

      {!current ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            {([["todo", "まだ送っていない", todo.length], ["sent", "送った（届く待ち）", sent.length]] as const).map(([k, label, n]) => (
              <button key={k} onClick={() => setTab(k)} className={"text-lg font-bold rounded-xl py-4 border-2 " + (tab === k ? (k === "todo" ? "bg-blue-600 border-blue-600 text-white" : "bg-gray-700 border-gray-700 text-white") : "bg-white border-gray-300 text-gray-600")}>
                {label}（{n}）
              </button>
            ))}
          </div>
          {cards.length === 0 && <p className="text-center py-10 text-lg text-gray-400">{tab === "todo" ? "発注するものはありません" : "届くのを待っている発注はありません"}</p>}
          {tab === "todo" && todo.map(g => (
            <button key={g.po.id} onClick={() => { setPoId(g.po.id); setPrinted(false); setDone(""); window.scrollTo(0, 0) }}
              className={big + " text-left bg-white border-2 " + (g.po.supplier_id ? "border-blue-400 hover:bg-blue-50" : "border-amber-400 bg-amber-50")}>
              <span className="inline-block text-sm font-bold px-2 py-1 rounded bg-amber-200 text-amber-900 mr-2">未送付</span>{name(g.po)}
              <span className="block text-base mt-1 text-gray-600">{g.lines.length}品</span>
              <span className="block text-sm font-normal text-gray-500 truncate">{g.lines.map(l => l.product_name).join("、")}</span>
            </button>
          ))}
          {tab === "sent" && sent.map(g => (
            <div key={g.po.id} className="rounded-xl border-2 border-gray-300 bg-gray-100 p-4 space-y-1">
              <p className="text-xl font-bold text-gray-700"><span className="inline-block text-sm font-bold px-2 py-1 rounded bg-gray-700 text-white mr-2">✓ 送った</span>{name(g.po)}</p>
              <p className="text-base text-gray-600">{g.po.ordered_at ? `${parseDbDate(g.po.ordered_at).toLocaleDateString("ja-JP")} に発注　` : ""}{g.po.status === "部分入荷" ? "一部が届きました" : "まだ届いていません"}</p>
              {g.lines.map(l => <p key={l.id} className="text-base text-gray-600">・{l.product_name}　×{l.quantity}</p>)}
              <a href={`/admin/purchase-orders/print?ids=${g.po.id}`} target="_blank" rel="noreferrer" className="inline-block text-base underline text-blue-700 pt-1">もう一度印刷する</a>
            </div>
          ))}
        </>
      ) : (
        <>
          <button onClick={() => setPoId("")} className="text-lg font-bold text-blue-700 underline">← 仕入先の一覧に戻る</button>
          <h2 className="text-2xl font-bold">{name(current.po)}</h2>

          {!current.po.supplier_id && (
            <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-4 space-y-2">
              <p className="text-lg font-bold">先に、仕入先を選んでください</p>
              <SupplierSearchSelect suppliers={suppliers} value="" onChange={chooseSupplier} />
              <p className="text-sm text-gray-600">商品ごとに仕入先が違うときは、<Link href="/admin/pool-easy" className="underline">かんたん発注プール</Link> で分けてください。</p>
            </div>
          )}

          {current.lines.map(l => {
            const clinic = (l.note || "").match(/^\[(.+?)\]/)?.[1]
            return (
              <div key={l.id} className="rounded-xl border-2 border-gray-200 bg-white p-4 space-y-2">
                <p className="text-lg font-bold">{l.product_name}</p>
                {clinic && <p className="text-sm text-gray-500">{clinic} の分</p>}
                <div className="flex items-center gap-3 justify-end">
                  <span className="text-base">発注する数</span>
                  <button onClick={() => setQty(l, Number(l.quantity) - 1)} className="w-14 h-14 text-3xl font-bold rounded-lg border-2 border-gray-300 bg-white">−</button>
                  <span className="w-16 text-center text-2xl font-bold">{l.quantity}</span>
                  <button onClick={() => setQty(l, Number(l.quantity) + 1)} className="w-14 h-14 text-3xl font-bold rounded-lg border-2 border-gray-300 bg-white">＋</button>
                </div>
              </div>
            )
          })}

          {current.po.supplier_id && (
            <>
              <a href={`/admin/purchase-orders/print?ids=${current.po.id}`} target="_blank" rel="noreferrer" onClick={() => setPrinted(true)}
                className={big + " block text-center bg-blue-600 text-white"}>③ 🖨 発注書を印刷する</a>
              <button onClick={markOrdered} disabled={busy} className={big + " " + (printed ? "bg-emerald-600 text-white" : "bg-white border-2 border-emerald-600 text-emerald-700")}>
                {busy ? "処理中…" : "④ 送ったので「発注済」にする"}
              </button>
              <p className="text-sm text-gray-500">メールで送る・商品を削除するときは、<Link href={`/admin/purchase-orders/${current.po.id}`} className="underline">くわしい発注書</Link> を開いてください。</p>
            </>
          )}
        </>
      )}
    </div>
  )
}
