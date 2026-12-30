"use client"

// かんたん入荷: ① 届いた仕入先を押す → ② 届いた商品と数を確かめる → ③ 入荷を確定する。
// 在庫への加算・仕入履歴・発注書の状態の更新は receivePoLine（lib/po-receipt）で行う。
import { useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { BulkDeliveryBar } from "@/app/admin/_components/BulkDeliveryBar"
import { loadLinkIndex, describePoLine, type LinkIndex } from "@/lib/po-line-link"
import { PoLineLinkBadge } from "@/app/admin/_components/PoLineLinkBadge"
import { supabase, fetchAll } from "@/lib/supabase"
import { receivePoLine } from "@/lib/po-receipt"
import { allocateStockToWaitingOrders } from "@/lib/order-stock"
import { parseDbDate } from "@/lib/invoice"

type PO = { id: string; po_number: string | null; supplier_id: string | null; status: string; ordered_at: string | null }
type Line = { id: string; purchase_order_id: string; product_id: string | null; product_name: string | null; quantity: number; received_quantity: number | null; note: string | null; source_order_item_id?: string | null }

const rest = (l: Line) => Math.max(0, Number(l.quantity) - Number(l.received_quantity || 0))
const kata = (s: string) => String(s || "").normalize("NFKC").toLowerCase().replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60))

export default function EasyReceivingPage() {
  const [pos, setPos] = useState<PO[]>([])
  const [lines, setLines] = useState<Line[]>([])
  const [suppliers, setSuppliers] = useState<Map<string, string>>(new Map())
  const [loading, setLoading] = useState(true)
  const [linkIndex, setLinkIndex] = useState<LinkIndex | null>(null)
  const [poId, setPoId] = useState("")
  const [qty, setQty] = useState<Map<string, number>>(new Map())   // 明細id → 今回届いた数（0 は届いていない）
  const [q, setQ] = useState("")
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ count: number; notes: string[]; errors: string[] } | null>(null)

  async function load() {
    const [p, l, s, links] = await Promise.all([
      supabase.from("purchase_orders").select("id,po_number,supplier_id,status,ordered_at").in("status", ["発注済", "発注済み", "部分入荷"]).order("ordered_at", { ascending: false }).limit(300),
      fetchAll("purchase_order_items", "id,purchase_order_id,product_id,product_name,quantity,received_quantity,note,source_order_item_id"),
      supabase.from("suppliers").select("id,name").limit(50000),
      loadLinkIndex(),
    ])
    setPos((p.data as PO[]) || [])
    setLinkIndex(links)
    setLines((l as Line[]) || [])
    setSuppliers(new Map((s.data || []).map((x: { id: string; name: string }) => [x.id, x.name])))
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  const supplierName = (p: PO) => (p.supplier_id && suppliers.get(p.supplier_id)) || "仕入先が未設定"
  const cards = useMemo(() => pos
    .map(p => ({ po: p, lines: lines.filter(l => l.purchase_order_id === p.id && rest(l) > 0) }))
    .filter(g => g.lines.length > 0)
    .filter(g => !q.trim() || kata(`${supplierName(g.po)} ${g.po.po_number || ""} ${g.lines.map(l => l.product_name).join(" ")}`).includes(kata(q.trim()))),
    [pos, lines, suppliers, q])

  const current = cards.find(g => g.po.id === poId) || null
  const picked = current ? current.lines.filter(l => (qty.get(l.id) || 0) > 0) : []

  function open(id: string) {
    const g = cards.find(x => x.po.id === id)
    setPoId(id)
    setQty(new Map((g?.lines || []).map(l => [l.id, rest(l)])))   // はじめは、全部届いたものとする
    window.scrollTo(0, 0)
  }
  const setOne = (l: Line, n: number) => setQty(m => new Map(m).set(l.id, Math.max(0, Math.min(rest(l), Math.floor(n) || 0))))

  async function confirmReceive() {
    if (!current || picked.length === 0 || busy) return
    if (!confirm(`${supplierName(current.po)}\n\n${picked.length}品の入荷を確定します。在庫が増えます。よろしいですか？`)) return
    setBusy(true)
    const errors: string[] = []
    const productIds: string[] = []
    let count = 0
    for (const l of picked) {
      const r = await receivePoLine(l.id, qty.get(l.id) || 0)
      if (!r.ok) { errors.push(`${l.product_name}: ${r.error}`); continue }
      count++
      if (l.product_id) productIds.push(l.product_id)
    }
    const a = await allocateStockToWaitingOrders(productIds)   // 待っている注文に、先に注文した順で取り置く
    const notes = a.allocations.map(x => `${x.clinicName}：${x.productName} ×${x.qty}`)
    setDone({ count, notes, errors: [...errors, ...a.errors] })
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
        <h1 className="text-2xl font-extrabold text-gray-900">📦 かんたん入荷</h1>
        <Link href="/admin/receiving-from-po" className="shrink-0 text-base font-bold px-4 py-3 rounded-xl border-2 border-gray-300 bg-white text-gray-700 hover:bg-gray-50 no-print">✕ かんたん画面をやめる</Link>
      </div>
      <p className="text-base text-gray-600">① 届いた仕入先を押す → ② 数を確かめる → ③ 入荷を確定</p>

      {done && (
        <div className="bg-emerald-50 rounded-xl p-4 space-y-3" style={{ border: "3px solid #10b981" }}>
          <p className="text-xl font-bold text-emerald-900">✅ {done.count}品の入荷ができました</p>
          {done.notes.length > 0 && (
            <div className="text-base">
              <p className="font-bold">取り置きした分（この医院の注文に使います）</p>
              {done.notes.map((n, i) => <p key={i}>・{n}</p>)}
            </div>
          )}
          {done.errors.map((e, i) => <p key={i} className="text-base font-bold text-red-700">⚠ {e}</p>)}
          <Link href="/admin/delivery-easy" className={big + " block text-center bg-emerald-600 text-white"}>🚚 次へ：納品書を作る</Link>
          <button onClick={() => setDone(null)} className="text-base underline text-gray-600">続けて入荷する</button>
        </div>
      )}

      {!current ? (
        <>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="仕入先や商品の名前で探す" className="w-full text-lg px-4 py-3 rounded-xl border-2 border-gray-200 bg-white" />
          {cards.length === 0 && <p className="text-center py-10 text-lg text-gray-400">届く予定の商品はありません</p>}
          {cards.map(g => (
            <button key={g.po.id} onClick={() => open(g.po.id)} className={big + " text-left bg-white border-2 border-blue-400 hover:bg-blue-50"}>
              {supplierName(g.po)}
              <span className="block text-base mt-1 text-gray-600">
                {g.po.ordered_at ? `${parseDbDate(g.po.ordered_at).toLocaleDateString("ja-JP")} に注文　` : ""}{g.lines.length}品
              </span>
              <span className="block text-sm font-normal text-gray-500 truncate">{g.lines.map(l => l.product_name).join("、")}</span>
            </button>
          ))}
        </>
      ) : (
        <>
          <button onClick={() => setPoId("")} className="text-lg font-bold text-blue-700 underline">← 仕入先の一覧に戻る</button>
          <h2 className="text-2xl font-bold">{supplierName(current.po)}</h2>
          <p className="text-base text-gray-600">届いていない商品は、チェックを外してください。数が少ないときは、数を直してください。</p>
          {current.lines.map(l => {
            const n = qty.get(l.id) || 0
            return (
              <div key={l.id} className={"rounded-xl border-2 p-4 " + (n > 0 ? "border-emerald-500 bg-emerald-50" : "border-gray-200 bg-white")}>
                <label className="flex items-start gap-3">
                  <input type="checkbox" checked={n > 0} onChange={() => setOne(l, n > 0 ? 0 : rest(l))} className="mt-1 w-7 h-7 shrink-0" />
                  <span>
                    <span className="block text-lg font-bold text-gray-900">{l.product_name}</span>
                    <span className="block text-sm text-gray-500">注文した残り {rest(l)}個</span>
                  </span>
                </label>
                {linkIndex && <div className="mt-2 ml-10"><PoLineLinkBadge link={describePoLine(l, linkIndex)} /></div>}
                <div className="flex items-center gap-3 mt-3 justify-end">
                  <span className="text-base">届いた数</span>
                  <button onClick={() => setOne(l, n - 1)} className="w-14 h-14 text-3xl font-bold rounded-lg border-2 border-gray-300 bg-white">−</button>
                  <input type="number" inputMode="numeric" value={n} onChange={e => setOne(l, Number(e.target.value))} className="w-20 h-14 text-center text-2xl font-bold rounded-lg border-2 border-gray-300 bg-white" />
                  <button onClick={() => setOne(l, n + 1)} className="w-14 h-14 text-3xl font-bold rounded-lg border-2 border-gray-300 bg-white">＋</button>
                </div>
              </div>
            )
          })}
          <button onClick={confirmReceive} disabled={busy || picked.length === 0} className={big + " bg-emerald-600 text-white disabled:bg-gray-300 sticky bottom-3"}>
            {busy ? "処理中…" : `入荷を確定する（${picked.length}品）`}
          </button>
        </>
      )}

      <p className="text-sm text-gray-400 pt-4">
        仕入の値段を直すとき・入荷の取消は <Link href="/admin/receiving-from-po" className="underline">くわしい入荷画面</Link>、発注書が無い品物や納品書のPDF読み込みは <Link href="/admin/receiving" className="underline">仕入の入力画面</Link> を使ってください。
      </p>
      {!current && <BulkDeliveryBar refreshKey={done ? done.count : 0} />}
    </div>
  )
}
