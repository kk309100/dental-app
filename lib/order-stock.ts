// 受注処理の時点で、在庫を引く（引当）ための、共通の処理。
// ・order_items.stock_deducted = その明細で、すでに在庫から引いた数。空（null）は、まだ引いていない（または、昔のやり方）
// ・「残りの必要数」= 注文数 − 直送で入荷済みの数 − すでに引いた数。在庫が足りるかの判定は、すべて、この数で行う
// ・引く／戻すは、必ず、履歴（stock_movements）を残す。商品の在庫は、現在値と一致するときだけ書き換える（同時に操作されても、ずれない）
// ・動くのは、箱（NEXT_PUBLIC_ENV_LABEL がある環境）だけ。本番は、これまでどおり、納品書を作るときに引く
import { supabase } from "@/lib/supabase"
import { isStockOrderClinic } from "@/lib/stock-order-clinic"

export const STOCK_RESERVE_ENABLED = !!process.env.NEXT_PUBLIC_ENV_LABEL

type LineLike = { quantity: number | null; delivered_quantity?: number | null; stock_deducted?: number | null }

// 在庫から、これから引く必要がある数（直送で入荷済みの分と、すでに引いた分を除く）
export function remainingNeed(it: LineLike): number {
  const q = Number(it.quantity || 0)
  const direct = Math.min(Number(it.delivered_quantity || 0), q)
  const done = Math.min(Number(it.stock_deducted || 0), Math.max(0, q - direct))
  return Math.max(0, q - direct - done)
}

type Result = { reserved: number; short: number; errors: string[] }

async function changeStock(productId: string, before: number, after: number): Promise<boolean> {
  const { data, error } = await supabase.from("products").update({ stock: after }).eq("id", productId).eq("stock", before).select("id")
  return !error && !!data && data.length > 0
}

async function logMove(productId: string, type: string, qty: number, before: number, after: number, itemId: string, reason: string) {
  try {
    await supabase.from("stock_movements").insert({
      product_id: productId, movement_type: type, quantity: qty, before_stock: before, after_stock: after,
      ref_type: "order_item", ref_id: itemId, reason,
    })
  } catch { /* 履歴テーブルが無い環境ではスキップ */ }
}

// 注文の明細のうち、在庫が足りる行の分だけ、在庫から引く（足りない行は、引かない）
export async function reserveOrderStock(orderId: string, label?: string, skipItemIds: string[] = []): Promise<Result> {
  const res: Result = { reserved: 0, short: 0, errors: [] }
  if (!STOCK_RESERVE_ENABLED) return res
  const { data: order } = await supabase.from("orders").select("id,clinic_id,status,delivery_number").eq("id", orderId).single()
  if (!order || ["納品済み", "納品済", "キャンセル", "取消"].includes(order.status)) return res
  const { data: clinic } = await supabase.from("clinics").select("name,clinic_code").eq("id", order.clinic_id).single()
  if (isStockOrderClinic(clinic)) return res   // 在庫分発注用の注文は、自社の在庫に関係しない

  const { data: its, error } = await supabase.from("order_items").select("id,product_id,quantity,delivered_quantity,stock_deducted").eq("order_id", orderId)
  if (error || !its) { res.errors.push("明細の取得に失敗しました"); return res }
  const reason = `${label || "受注処理（在庫を確保）"} ${order.delivery_number || ""}`.trim()

  for (const it of its) {
    if (!it.product_id || skipItemIds.includes(it.id)) continue
    const need = remainingNeed(it)
    if (need <= 0) continue
    const { data: p } = await supabase.from("products").select("id,stock,stock_managed").eq("id", it.product_id).single()
    if (!p || p.stock_managed === false) continue
    const before = Number(p.stock || 0)
    if (before < need) { res.short++; continue }
    const after = before - need
    if (!(await changeStock(p.id, before, after))) { res.errors.push("在庫が同時に変わったため、引けませんでした。もう一度、お試しください"); continue }
    const { error: ue } = await supabase.from("order_items").update({ stock_deducted: Number(it.stock_deducted || 0) + need }).eq("id", it.id)
    if (ue) {
      await changeStock(p.id, after, before)   // 覚えられなかったので、引いた在庫を戻す
      res.errors.push("引いた数を、記録できませんでした: " + ue.message)
      continue
    }
    await logMove(p.id, "出庫", -need, before, after, it.id, reason)
    res.reserved++
  }
  return res
}

// 引いてあった在庫を、戻す（キャンセル・削除・数量の変更・商品の変更のとき）。itemIds を渡すと、その明細だけ
export async function releaseOrderStock(orderId: string, reason: string, itemIds?: string[]): Promise<Result> {
  const res: Result = { reserved: 0, short: 0, errors: [] }
  const { data: its, error } = await supabase.from("order_items").select("id,product_id,stock_deducted").eq("order_id", orderId)
  if (error || !its) { res.errors.push("明細の取得に失敗しました"); return res }
  for (const it of its) {
    if (itemIds && !itemIds.includes(it.id)) continue
    const back = Number(it.stock_deducted || 0)
    if (back <= 0 || !it.product_id) continue
    const { data: p } = await supabase.from("products").select("id,stock").eq("id", it.product_id).single()
    if (!p) continue
    const before = Number(p.stock || 0)
    const after = before + back
    if (!(await changeStock(p.id, before, after))) { res.errors.push("在庫が同時に変わったため、戻せませんでした。もう一度、お試しください"); continue }
    await supabase.from("order_items").update({ stock_deducted: 0 }).eq("id", it.id)
    await logMove(p.id, "出庫修正", back, before, after, it.id, reason)
    res.reserved++
  }
  return res
}
