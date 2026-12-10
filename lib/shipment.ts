// 注文を出荷確定する: 納品書（delivery_slips）を医院ごとに作り、注文を納品済みにして、在庫を引く。
// 画面の古い値は使わず、直前に読み直してから処理する。すでに納品済み・キャンセルの注文は対象にしない。
import { supabase } from "@/lib/supabase"
import { remainingNeed } from "@/lib/order-stock"

const CLOSED = ["納品済み", "納品済", "キャンセル", "取消"]

export async function shipOrders(orderIds: string[]): Promise<{ shipped: string[]; slips: number; errors: string[] }> {
  const res = { shipped: [] as string[], slips: 0, errors: [] as string[] }
  const { data: all, error } = await supabase.from("orders").select("id,clinic_id,status,total_price").in("id", orderIds)
  if (error || !all) { res.errors.push("注文の取得に失敗しました"); return res }
  const orders = all.filter(o => !CLOSED.includes(o.status))
  if (orders.length === 0) return res

  const byClinic = new Map<string, typeof orders>()
  for (const o of orders) byClinic.set(o.clinic_id, [...(byClinic.get(o.clinic_id) || []), o])

  const now = new Date()
  const today = now.toISOString().slice(0, 10)
  for (const [clinicId, ords] of byClinic) {
    const ids = ords.map(o => o.id)
    const { data: items, error: ie } = await supabase.from("order_items")
      .select("id,order_id,product_id,quantity,delivered_quantity,stock_deducted").in("order_id", ids)
    if (ie || !items) { res.errors.push("明細の取得に失敗しました"); continue }

    const { data: existing } = await supabase.from("delivery_slips").select("id").eq("delivered_on", today)
    const slipNo = `DS-${today.replace(/-/g, "")}-${String((existing?.length || 0) + 1).padStart(4, "0")}`
    let slipId: string | null = null
    const { data: slip } = await supabase.from("delivery_slips").insert({
      slip_number: slipNo, clinic_id: clinicId, delivered_on: today,
      total_amount: ords.reduce((s, o) => s + Number(o.total_price || 0), 0),
      status: "出荷済", shipped_at: now.toISOString(),
    }).select("id").single()
    if (slip) { slipId = slip.id; res.slips++ }

    const patch: Record<string, unknown> = { status: "納品済み", delivered_at: now.toISOString() }
    if (slipId) patch.delivery_slip_id = slipId
    let ue = (await supabase.from("orders").update(patch).in("id", ids)).error
    if (ue) ue = (await supabase.from("orders").update({ status: "納品済み" }).in("id", ids)).error
    if (ue) { res.errors.push("注文を納品済みにできませんでした: " + ue.message); continue }
    res.shipped.push(...ids)

    for (const it of items) {
      if (!it.product_id) continue
      const deduct = remainingNeed(it)
      if (deduct <= 0) continue
      const { data: p } = await supabase.from("products").select("stock,stock_managed").eq("id", it.product_id).single()
      if (!p || p.stock_managed === false) continue
      const before = Number(p.stock || 0)
      const after = before - deduct
      const { error: pe } = await supabase.from("products").update({ stock: after }).eq("id", it.product_id)
      if (pe) { res.errors.push("在庫を引けない商品がありました: " + pe.message); continue }
      await supabase.from("order_items").update({ stock_deducted: Number(it.stock_deducted || 0) + deduct }).eq("id", it.id)
      await supabase.from("stock_movements").insert({
        product_id: it.product_id, movement_type: "出庫", quantity: -deduct,
        before_stock: before, after_stock: after, ref_type: "order_item", ref_id: it.id, reason: slipNo,
      })
    }
  }
  return res
}
