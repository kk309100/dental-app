"use client"

import { useEffect, useState } from "react"
import { supabase, fetchAll, fetchInChunks } from "@/lib/supabase"
import { bulkUpsertClinicPrices } from "@/lib/pricing"
import { fmtYen } from "@/lib/invoice"
import { sortByInputOrder } from "@/lib/order-item-sort"

type Order = { id: string; clinic_id: string; delivery_number: string | null; delivery_slip_id: string | null }
type Item = { id: string; order_id: string; product_id: string | null; product_name: string | null; quantity: number; price: number }

// 納品書管理の上に出る「価格未確定」の納品書。医院ごとに単価を直して、確定する。
export function PendingPrices({ onConfirmed }: { onConfirmed: () => void }) {
  const [orders, setOrders] = useState<Order[]>([])
  const [items, setItems] = useState<Item[]>([])
  const [names, setNames] = useState<Map<string, string>>(new Map())
  const [costs, setCosts] = useState<Map<string, number>>(new Map())   // 商品の仕入れ値（入荷のたびに更新される原価）
  const [open, setOpen] = useState("")
  const [busy, setBusy] = useState(false)

  async function load() {
    const o = (await fetchAll("orders", "id,clinic_id,delivery_number,delivery_slip_id", q => q.eq("price_pending", true).order("created_at"))) as unknown as Order[]
    if (o.length === 0) { setOrders([]); setItems([]); return }
    const [i, c] = await Promise.all([
      fetchInChunks("order_items", "id,order_id,product_id,product_name,quantity,price,sort_no", "order_id", o.map(x => x.id)),
      fetchAll("clinics", "id,name", q => q.order("id")),
    ])
    const productIds = Array.from(new Set((i.data as unknown as Item[]).map(x => x.product_id).filter(Boolean) as string[]))
    const p = productIds.length ? await fetchInChunks("products", "id,cost", "id", productIds) : { data: [] }
    setCosts(new Map((p.data as unknown as { id: string; cost: number | null }[]).map(x => [x.id, Number(x.cost || 0)])))
    setOrders(o)
    setItems(sortByInputOrder(i.data as unknown as Item[]))
    setNames(new Map((c as unknown as { id: string; name: string }[]).map(x => [x.id, x.name])))
  }
  useEffect(() => { load() }, [])

  const total = (orderId: string, list: Item[]) => list.filter(i => i.order_id === orderId).reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0)

  async function savePrice(clinicId: string, item: Item, price: number) {
    if (!(price >= 0) || price === Number(item.price)) return
    const { error } = await supabase.from("order_items").update({ price }).eq("id", item.id)
    if (error) { alert("単価を保存できませんでした: " + error.message); return }
    if (price > 0) await bulkUpsertClinicPrices(clinicId, [{ product_id: item.product_id, price }])
    const next = items.map(i => i.id === item.id ? { ...i, price } : i)
    setItems(next)
    await supabase.from("orders").update({ total_price: total(item.order_id, next) }).eq("id", item.order_id)
  }

  // 仕入れ値は、商品の原価として保存する（過去の仕入れの記録は、変えない）
  async function saveCost(productId: string, cost: number) {
    if (!(cost >= 0) || cost === (costs.get(productId) || 0)) return
    const { error } = await supabase.from("products").update({ cost }).eq("id", productId)
    if (error) { alert("仕入れ値を保存できませんでした: " + error.message); return }
    setCosts(prev => new Map(prev).set(productId, cost))
  }

  async function confirmClinic(clinicId: string) {
    if (busy) return
    setBusy(true)
    try {
      const mine = orders.filter(o => o.clinic_id === clinicId)
      const ids = mine.map(o => o.id)
      // 画面の値ではなく、保存されている値を読み直して確かめる
      const latest = (await fetchInChunks("order_items", "id,order_id,quantity,price", "order_id", ids)).data as unknown as Item[]
      if (latest.some(i => !Number(i.price))) { alert("単価が 0円の商品があります。金額を入れてから、確定してください"); return }
      for (const o of mine) {
        const { error } = await supabase.from("orders").update({ total_price: total(o.id, latest), price_pending: false }).eq("id", o.id)
        if (error) { alert("確定できませんでした: " + error.message); return }
      }
      for (const slipId of Array.from(new Set(mine.map(o => o.delivery_slip_id).filter(Boolean)))) {
        const { data } = await supabase.from("orders").select("total_price").eq("delivery_slip_id", slipId)
        await supabase.from("delivery_slips").update({ total_amount: (data || []).reduce((s, x) => s + Number(x.total_price || 0), 0) }).eq("id", slipId)
      }
      window.open(`/admin/deliveries/print?ids=${ids.join(",")}&merge=1`, "_blank")
      await load()
      onConfirmed()
    } finally { setBusy(false) }
  }

  if (orders.length === 0) return null
  const clinicIds = Array.from(new Set(orders.map(o => o.clinic_id)))
  return (
    <div className="rounded-xl border-2 border-amber-400 bg-amber-50 p-3 space-y-2">
      <h2 className="font-bold text-amber-900">💴 価格未確定の納品書（{clinicIds.length}医院）</h2>
      <p className="text-xs text-amber-800">単価を確かめて「価格を確定」を押すと、印刷の画面が開きます。確定するまで、印刷と請求はできません。</p>
      {clinicIds.map(cid => {
        const mine = orders.filter(o => o.clinic_id === cid)
        const lines = items.filter(i => mine.some(o => o.id === i.order_id))
        const sum = lines.reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0)
        const zero = lines.filter(i => !Number(i.price)).length
        return (
          <div key={cid} className="rounded-lg border border-amber-300 bg-white">
            <button onClick={() => setOpen(open === cid ? "" : cid)} className="w-full flex items-center justify-between gap-2 px-3 py-3 text-left">
              <span className="font-bold">{open === cid ? "▼" : "▶"} {names.get(cid) || "(医院不明)"}　<span className="font-normal text-sm text-gray-500">{lines.length}品</span></span>
              <span className="font-bold tabular-nums">{zero > 0 && <span className="mr-2 text-xs text-red-600">0円 {zero}品</span>}{fmtYen(sum)}</span>
            </button>
            {open === cid && (
              <div className="border-t border-amber-200 px-3 py-2 space-y-2">
                {lines.map(i => {
                  const cost = i.product_id ? costs.get(i.product_id) || 0 : 0
                  const price = Number(i.price || 0)
                  const rate = price > 0 && cost > 0 ? Math.round((price - cost) / price * 1000) / 10 : null
                  return (
                  <div key={i.id} className="flex items-center gap-2 flex-wrap">
                    <span className="flex-1 min-w-[180px] text-sm font-bold">{i.product_name}　×{i.quantity}</span>
                    <span className="text-xs text-gray-500">仕入</span>
                    {i.product_id ? (
                      <input key={`cost-${i.id}-${cost}`} type="number" inputMode="numeric" min={0} defaultValue={cost} aria-label="仕入れ値"
                        onBlur={e => e.target.value !== "" && saveCost(i.product_id!, Number(e.target.value))}
                        onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur() }}
                        className="w-24 rounded border border-gray-300 px-2 py-1 text-right" />
                    ) : <span className="w-24 text-right text-sm text-gray-400">—</span>}
                    <span className="text-xs text-gray-500">単価</span>
                    <input type="number" inputMode="numeric" min={0} defaultValue={Number(i.price || 0)}
                      onBlur={e => savePrice(cid, i, Number(e.target.value))}
                      onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur() }}
                      className={"w-28 rounded border px-2 py-1 text-right " + (Number(i.price) ? "border-gray-300" : "border-red-400 bg-yellow-100")} />
                    <span className="w-24 text-right text-sm tabular-nums">{fmtYen(Number(i.price || 0) * Number(i.quantity || 0))}</span>
                    <span className={"w-20 text-right text-xs tabular-nums " + (rate !== null && rate < 0 ? "text-red-600 font-bold" : "text-gray-500")}>{rate === null ? "" : `粗利 ${rate}%`}</span>
                  </div>
                  )
                })}
                <button onClick={() => confirmClinic(cid)} disabled={busy} className="w-full rounded-lg bg-emerald-600 text-white font-bold py-2.5 disabled:bg-gray-300">
                  {busy ? "処理中…" : "✓ 価格を確定して印刷"}
                </button>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
