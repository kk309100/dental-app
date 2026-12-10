"use client"

// かんたん発注: ① 仕入先を押す → ② 中身を確かめる → ③ 印刷してFAX → 「発注済にする」。
// まだ送っていない発注書（下書き・未送付）だけを扱う。
import { useEffect, useState } from "react"
import Link from "next/link"
import { supabase } from "@/lib/supabase"
import { rememberDefaultSupplier } from "@/lib/po-pool"
import { logOp } from "@/lib/op-log"
import SupplierSearchSelect from "../_components/SupplierSearchSelect"

type PO = { id: string; po_number: string | null; supplier_id: string | null; status: string }
type Line = { id: string; purchase_order_id: string; product_id: string | null; product_name: string | null; quantity: number; note: string | null }
type Supplier = { id: string; name: string; maker_name: string | null }

const NOT_SENT = ["下書き", "未送付"]

export default function EasyPurchasePage() {
  const [pos, setPos] = useState<PO[]>([])
  const [lines, setLines] = useState<Line[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [loading, setLoading] = useState(true)
  const [poId, setPoId] = useState("")
  const [busy, setBusy] = useState(false)
  const [printed, setPrinted] = useState(false)
  const [done, setDone] = useState("")

  async function load() {
    const [p, s] = await Promise.all([
      supabase.from("purchase_orders").select("id,po_number,supplier_id,status").in("status", NOT_SENT).limit(300),
      supabase.from("suppliers").select("id,name,maker_name").order("name").limit(50000),
    ])
    const list = (p.data as PO[]) || []
    const { data: l } = list.length
      ? await supabase.from("purchase_order_items").select("id,purchase_order_id,product_id,product_name,quantity,note").in("purchase_order_id", list.map(x => x.id)).limit(10000)
      : { data: [] }
    setPos(list)
    setLines((l as Line[]) || [])
    setSuppliers((s.data as Supplier[]) || [])
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  const name = (p: PO) => suppliers.find(s => s.id === p.supplier_id)?.name || "仕入先が決まっていません"
  const cards = pos.map(p => ({ po: p, lines: lines.filter(l => l.purchase_order_id === p.id) })).filter(g => g.lines.length > 0)
  const current = cards.find(g => g.po.id === poId) || null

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
          {cards.length === 0 && <p className="text-center py-10 text-lg text-gray-400">発注するものはありません</p>}
          {cards.map(g => (
            <button key={g.po.id} onClick={() => { setPoId(g.po.id); setPrinted(false); setDone(""); window.scrollTo(0, 0) }}
              className={big + " text-left bg-white border-2 " + (g.po.supplier_id ? "border-blue-400 hover:bg-blue-50" : "border-amber-400 bg-amber-50")}>
              {name(g.po)}
              <span className="block text-base mt-1 text-gray-600">{g.lines.length}品</span>
              <span className="block text-sm font-normal text-gray-500 truncate">{g.lines.map(l => l.product_name).join("、")}</span>
            </button>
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
              <p className="text-sm text-gray-600">商品ごとに仕入先が違うときは、<Link href="/admin/purchase-orders/pool" className="underline">発注プール</Link> で分けてください。</p>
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
