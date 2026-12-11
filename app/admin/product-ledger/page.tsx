"use client"

// 商品元帳: 商品1つの在庫の増減を、日付順に「入・出・残」で見る。読むだけの画面（何も書き換えない）。
// 残は「今の在庫」から記録をさかのぼって計算する（一番下の残が、今の在庫と一致する）。
import { useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { supabase, fetchAll, fetchInChunks } from "@/lib/supabase"
import { applyProductSearch } from "@/lib/product-search"
import { fmtYen, parseDbDate } from "@/lib/invoice"
import { downloadCSV, toCSV } from "@/lib/csv"

type Product = { id: string; name: string; product_code: string | null; stock: number | null; manufacturer: string | null; cost: number | null; price: number | null }
type Row = { id: string; date: string; type: string; party: string; note: string; qty: number; price: number | null; balance: number }
const COLS = "id,name,product_code,stock,manufacturer,cost,price"
const dayOf = (v: string) => parseDbDate(v).toLocaleDateString("sv-SE")   // YYYY-MM-DD（日本の日付）

// よく使う期間
function periods() {
  const n = new Date(), y = n.getFullYear(), m = n.getMonth()
  const d = (x: Date) => x.toLocaleDateString("sv-SE")
  return [
    { label: "今月", from: d(new Date(y, m, 1)), to: d(new Date(y, m + 1, 0)) },
    { label: "先月", from: d(new Date(y, m - 1, 1)), to: d(new Date(y, m, 0)) },
    { label: "3か月", from: d(new Date(y, m - 2, 1)), to: d(new Date(y, m + 1, 0)) },
    { label: "今年", from: `${y}-01-01`, to: `${y}-12-31` },
    { label: "全部", from: "", to: "" },
  ]
}

export default function ProductLedgerPage() {
  const [q, setQ] = useState("")
  const [found, setFound] = useState<Product[]>([])
  const [product, setProduct] = useState<Product | null>(null)
  const [rows, setRows] = useState<Row[]>([])
  const [loading, setLoading] = useState(false)
  const [from, setFrom] = useState("")
  const [to, setTo] = useState("")

  useEffect(() => {   // /admin/product-ledger?product=ID で直接開ける
    const id = new URLSearchParams(window.location.search).get("product")
    if (id) supabase.from("products").select(COLS).eq("id", id).maybeSingle().then(({ data }) => { if (data) open(data as Product) })
  }, [])

  useEffect(() => {
    if (!q.trim()) { setFound([]); return }
    let stop = false
    const t = setTimeout(async () => {
      const { data } = await applyProductSearch(supabase.from("products").select(COLS), q).order("name").limit(30)
      if (!stop) setFound((data as Product[]) || [])
    }, 250)
    return () => { stop = true; clearTimeout(t) }
  }, [q])

  async function open(p: Product) {
    setLoading(true); setQ(""); setFound([])
    try {
      const { data: fresh } = await supabase.from("products").select(COLS).eq("id", p.id).single()
      const prod = (fresh as Product) || p
      setProduct(prod)
      const [mv, rc] = await Promise.all([
        fetchAll("stock_movements", "*", (x: any) => x.eq("product_id", p.id).order("occurred_at").order("id")),
        fetchAll("stock_receipts", "id,supplier_id,quantity,unit_price,created_at,memo", (x: any) => x.eq("product_id", p.id).order("created_at").order("id")),
      ])
      // 出庫は、注文の明細 → 注文 → 医院 をたどって、相手先と販売単価を付ける
      const itemIds = Array.from(new Set(mv.filter((m: any) => m.ref_type === "order_item" && m.ref_id).map((m: any) => m.ref_id)))
      const items = itemIds.length ? (await fetchInChunks("order_items", "id,order_id,price", "id", itemIds)).data || [] : []
      const orderIds = Array.from(new Set(items.map((i: any) => i.order_id)))
      const orders = orderIds.length ? (await fetchInChunks("orders", "id,clinic_id,delivery_number", "id", orderIds)).data || [] : []
      const clinicIds = Array.from(new Set(orders.map((o: any) => o.clinic_id).filter(Boolean)))
      const clinics = clinicIds.length ? (await fetchInChunks("clinics", "id,name", "id", clinicIds)).data || [] : []
      const supplierIds = Array.from(new Set(rc.map((r: any) => r.supplier_id).filter(Boolean)))
      const sups = supplierIds.length ? (await fetchInChunks("suppliers", "id,name", "id", supplierIds)).data || [] : []
      const byId = (list: any[]) => new Map(list.map((x: any) => [x.id, x]))
      const itemBy = byId(items), orderBy = byId(orders), clinicBy = byId(clinics), supBy = byId(sups)

      // 入庫の記録は仕入の記録と直接つながっていないので、同じ日・同じ数のものを1件ずつ対応させる
      const used = new Set<string>()
      let balance = Number(prod.stock || 0) - mv.reduce((s: number, m: any) => s + Number(m.quantity || 0), 0)
      setRows(mv.map((m: any) => {
        const qty = Number(m.quantity || 0)
        let party = "", note = m.reason || "", price: number | null = null
        if (m.ref_type === "order_item") {
          const it: any = itemBy.get(m.ref_id), o: any = it && orderBy.get(it.order_id)
          if (o) { party = (clinicBy.get(o.clinic_id) as any)?.name || ""; note = o.delivery_number || note; price = it.price ?? null }
        } else if (m.movement_type === "入庫" || m.movement_type === "仕入返品") {
          const free = rc.filter((x: any) => !used.has(x.id) && Number(x.quantity) === qty)
          const gap = (x: any) => Math.abs(Date.parse(dayOf(x.created_at)) - Date.parse(dayOf(m.occurred_at))) / 86400000
          const r: any = free.find((x: any) => gap(x) === 0) || free.find((x: any) => gap(x) <= 3)
          if (r) { used.add(r.id); party = (supBy.get(r.supplier_id) as any)?.name || "（仕入先なし）"; price = r.unit_price ?? null; note = r.memo || note }
        }
        balance += qty
        return { id: m.id, date: dayOf(m.occurred_at), type: m.movement_type || "", party, note, qty, price, balance }
      }))
    } finally { setLoading(false) }
  }

  const shown = useMemo(() => rows.filter(r => (!from || r.date >= from) && (!to || r.date <= to)), [rows, from, to])
  const carried = useMemo(() => {
    if (!product) return 0
    const before = rows.filter(r => from && r.date < from)
    if (before.length) return before[before.length - 1].balance
    return rows.length ? rows[0].balance - rows[0].qty : Number(product.stock || 0)
  }, [rows, from, product])
  const inTotal = shown.reduce((s, r) => s + Math.max(0, r.qty), 0)
  const outTotal = shown.reduce((s, r) => s + Math.max(0, -r.qty), 0)

  function exportCSV() {
    if (!product) return
    downloadCSV(`商品元帳_${product.product_code || product.name}.csv`, toCSV(shown.map(r => ({
      日付: r.date, 区分: r.type, 相手先: r.party, "伝票・メモ": r.note,
      入: r.qty > 0 ? r.qty : "", 出: r.qty < 0 ? -r.qty : "", 残: r.balance, 単価: r.price ?? "", 金額: r.price == null ? "" : r.price * Math.abs(r.qty),
    }))))
  }

  const th = "px-2 py-2 whitespace-nowrap", td = "px-2 py-2 border-t border-gray-100"
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2 no-print">
        <h1 className="text-2xl font-extrabold text-gray-900">商品元帳</h1>
        <Link href="/admin/stock-movements" className="text-sm text-gray-600 underline">在庫移動履歴 →</Link>
      </div>
      <div className="no-print">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="商品名・商品コードを入れて、商品を選ぶ" className="w-full max-w-xl px-3 py-3 text-lg border-2 border-gray-300 rounded-lg bg-white" />
        {found.length > 0 && (
          <div className="max-w-xl border border-gray-200 rounded-lg bg-white mt-1 max-h-80 overflow-auto">
            {found.map(p => (
              <button key={p.id} onClick={() => open(p)} className="block w-full text-left px-3 py-2 border-b border-gray-100 hover:bg-blue-50">
                <span className="font-bold">{p.name}</span>
                <span className="block text-xs text-gray-500">{p.product_code}　{p.manufacturer}　在庫 {p.stock ?? 0}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="bg-white border border-gray-200 rounded-lg p-3 space-y-2">
        <div className="flex items-center gap-2 flex-wrap">
          <b>期間</b>
          <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="border-2 border-gray-300 rounded px-2 py-2 bg-white" />
          〜
          <input type="date" value={to} onChange={e => setTo(e.target.value)} className="border-2 border-gray-300 rounded px-2 py-2 bg-white" />
        </div>
        <div className="flex gap-2 flex-wrap no-print">
          {periods().map(p => (
            <button key={p.label} onClick={() => { setFrom(p.from); setTo(p.to) }} className={"px-3 py-2 rounded border-2 font-bold text-sm " + (from === p.from && to === p.to ? "bg-blue-600 border-blue-600 text-white" : "bg-white border-gray-300 text-gray-700")}>{p.label}</button>
          ))}
        </div>
      </div>

      {loading && <p className="text-gray-400 py-8 text-center">読み込み中…</p>}
      {product && !loading && (
        <>
          <div className="bg-white border border-gray-200 rounded-lg p-3">
            <p className="text-lg font-bold">{product.name}</p>
            <p className="text-sm text-gray-500">{product.product_code}　{product.manufacturer}</p>
            <p className="text-sm mt-1">今の在庫 <b className="text-xl">{product.stock ?? 0}</b>　／　表の入 {inTotal}・出 {outTotal}</p>
            <p className="text-sm">今の仕入単価 <b>{product.cost == null ? "未登録" : fmtYen(product.cost)}</b>　／　定価（販売単価） <b>{product.price == null ? "未登録" : fmtYen(product.price)}</b></p>
          </div>
          <div className="flex justify-end gap-2 no-print">
            <button onClick={() => window.print()} className="px-3 py-2 bg-gray-900 text-white rounded font-bold text-sm">印刷</button>
            <button onClick={exportCSV} className="px-3 py-2 border border-gray-300 bg-white rounded font-bold text-sm">CSV</button>
          </div>
          <div className="bg-white border border-gray-200 rounded-lg overflow-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-100 text-left">
                <tr><th className={th}>日付</th><th className={th}>区分</th><th className={th}>相手先</th><th className={th}>伝票・メモ</th><th className={th + " text-right"}>入</th><th className={th + " text-right"}>出</th><th className={th + " text-right"}>残</th><th className={th + " text-right"}>単価</th><th className={th + " text-right"}>金額</th></tr>
              </thead>
              <tbody>
                <tr><td className={td} colSpan={6}>繰越</td><td className={td + " text-right font-bold"}>{carried}</td><td className={td} colSpan={2} /></tr>
                {shown.map(r => (
                  <tr key={r.id}>
                    <td className={td + " whitespace-nowrap"}>{r.date}</td>
                    <td className={td + " whitespace-nowrap"}>{r.type}</td>
                    <td className={td}>{r.party}</td>
                    <td className={td + " text-gray-500 text-xs"}>{r.note}</td>
                    <td className={td + " text-right text-emerald-700 font-bold"}>{r.qty > 0 ? r.qty : ""}</td>
                    <td className={td + " text-right text-red-600 font-bold"}>{r.qty < 0 ? -r.qty : ""}</td>
                    <td className={td + " text-right font-bold"}>{r.balance}</td>
                    <td className={td + " text-right"}>{r.price == null ? "" : fmtYen(r.price)}</td>
                    <td className={td + " text-right"}>{r.price == null ? "" : fmtYen(r.price * Math.abs(r.qty))}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {shown.length === 0 && <p className="text-center text-gray-400 py-6">この期間の増減の記録はありません</p>}
          </div>
          <p className="text-xs text-gray-500">「残」は、今の在庫から記録をさかのぼって計算しています。記録に残っていない増減は、繰越の数に含まれます。単価は、入庫は仕入単価、出庫は販売単価です。</p>
        </>
      )}
    </div>
  )
}
