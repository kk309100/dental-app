"use client"

// かんたん発注プール: ① 仕入先が決まっていない商品の仕入先を選ぶ → ② 「次へ」で発注（印刷）に進む。
import { useEffect, useState } from "react"
import Link from "next/link"
import { supabase } from "@/lib/supabase"
import { rememberDefaultSupplier } from "@/lib/po-pool"
import SupplierSearchSelect from "../_components/SupplierSearchSelect"

type PO = { id: string; supplier_id: string | null }
type Line = { id: string; purchase_order_id: string; product_id: string | null; product_name: string | null; quantity: number; note: string | null }
type Supplier = { id: string; name: string; maker_name: string | null }

export default function EasyPoolPage() {
  const [pos, setPos] = useState<PO[]>([])
  const [lines, setLines] = useState<Line[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState("")

  async function load() {
    const [p, s] = await Promise.all([
      supabase.from("purchase_orders").select("id,supplier_id").eq("status", "下書き").limit(300),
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

  const unassigned = new Set(pos.filter(p => !p.supplier_id).map(p => p.id))
  const waiting = lines.filter(l => unassigned.has(l.purchase_order_id))
  const groups = suppliers
    .map(s => ({ supplier: s, lines: lines.filter(l => pos.some(p => p.id === l.purchase_order_id && p.supplier_id === s.id)) }))
    .filter(g => g.lines.length > 0)

  // 合計金額を、明細から計算し直す
  async function retotal(poId: string) {
    const { data } = await supabase.from("purchase_order_items").select("quantity,unit_price").eq("purchase_order_id", poId)
    const total = (data || []).reduce((t, r) => t + Number(r.quantity) * Number(r.unit_price || 0), 0)
    await supabase.from("purchase_orders").update({ total_amount: total }).eq("id", poId)
    return (data || []).length
  }

  // 商品を、選んだ仕入先の下書き発注書へ移す
  async function assign(line: Line, supplierId: string) {
    if (!supplierId || busy) return
    setBusy(line.id)
    try {
      const { data: ex } = await supabase.from("purchase_orders").select("id").eq("supplier_id", supplierId).eq("status", "下書き").order("created_at", { ascending: false }).limit(1)
      let target = ex?.[0]?.id as string | undefined
      if (!target) {
        const now = new Date()
        const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`
        const { data: created, error } = await supabase.from("purchase_orders")
          .insert({ po_number: `POOL-${stamp}-${Math.floor(Math.random() * 9000) + 1000}`, supplier_id: supplierId, status: "下書き", total_amount: 0, note: "発注プール（医院注文から集約）" })
          .select("id").single()
        if (error || !created) { alert("発注書を作れませんでした: " + (error?.message || "")); return }
        target = created.id as string
      }
      const { error: me } = await supabase.from("purchase_order_items").update({ purchase_order_id: target }).eq("id", line.id)
      if (me) { alert("移せませんでした: " + me.message); return }
      await rememberDefaultSupplier([line.product_id], supplierId)   // 次回から、この仕入先が自動で入る
      await retotal(target)
      // 空になった「仕入先未定」の下書きは消す
      if ((await retotal(line.purchase_order_id)) === 0) await supabase.from("purchase_orders").delete().eq("id", line.purchase_order_id)
    } finally {
      await load()
      setBusy("")
    }
  }

  if (loading) return <p className="text-gray-400 text-center py-12 text-lg">読み込み中…</p>

  const big = "w-full text-xl font-bold rounded-xl py-5 px-4"
  const clinicOf = (l: Line) => (l.note || "").match(/^\[(.+?)\]/)?.[1]
  return (
    <div className="max-w-2xl mx-auto space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h1 className="text-2xl font-extrabold text-gray-900">🧺 かんたん発注プール</h1>
        <Link href="/admin/purchase-orders/pool" className="shrink-0 text-base font-bold px-4 py-3 rounded-xl border-2 border-gray-300 bg-white text-gray-700 hover:bg-gray-50">✕ かんたん画面をやめる</Link>
      </div>
      <p className="text-base text-gray-600">① 黄色の商品の仕入先を選ぶ → ② 「次へ」を押して発注する</p>

      {waiting.length > 0 && <h2 className="text-xl font-bold text-amber-800">仕入先が決まっていない商品（{waiting.length}品）</h2>}
      {waiting.map(l => (
        <div key={l.id} className="rounded-xl border-2 border-amber-400 bg-amber-50 p-4 space-y-2">
          <p className="text-lg font-bold">{l.product_name}　×{l.quantity}</p>
          {clinicOf(l) && <p className="text-sm text-gray-500">{clinicOf(l)} の分</p>}
          {busy === l.id ? <p className="text-base">保存しています…</p> : <SupplierSearchSelect suppliers={suppliers} value="" onChange={id => assign(l, id)} placeholder="ここを押して、仕入先を選ぶ" />}
        </div>
      ))}

      {groups.length > 0 && <h2 className="text-xl font-bold">仕入先が決まった商品</h2>}
      {groups.map(g => (
        <div key={g.supplier.id} className="rounded-xl border-2 border-gray-200 bg-white p-4">
          <p className="text-lg font-bold">{g.supplier.name}　（{g.lines.length}品）</p>
          {g.lines.map(l => <p key={l.id} className="text-base text-gray-600">・{l.product_name}　×{l.quantity}</p>)}
        </div>
      ))}

      {waiting.length === 0 && groups.length === 0 && <p className="text-center py-10 text-lg text-gray-400">発注するものはありません</p>}
      {groups.length > 0 && (
        <Link href="/admin/purchase-easy" className={big + " block text-center bg-emerald-600 text-white sticky bottom-3"}>② 次へ：発注書を印刷する</Link>
      )}
    </div>
  )
}
