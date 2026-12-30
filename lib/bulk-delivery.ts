// 入荷が終わったあと、納品できる商品を、医院ごとの納品書（価格未確定）にまとめて作る。
// 対象は、在庫を数えている商品で、今の在庫で届けられる明細だけ。同じ商品を複数の注文が待つときは、古い注文から割り当てる。
// 手入力の行と「在庫管理しない」商品は、届いたかを在庫で確かめられないので、対象にしない（注文に残る）。
import { supabase, fetchAll, fetchAllData } from "@/lib/supabase"
import { remainingNeed } from "@/lib/order-stock"
import { isStockOrderClinic } from "@/lib/stock-order-clinic"
import { splitOrderItems } from "@/lib/order-split"
import { shipOrders } from "@/lib/shipment"

type Order = { id: string; clinic_id: string; status: string; created_at: string }
type Item = { id: string; order_id: string; product_id: string | null; quantity: number; delivered_quantity?: number | null; stock_deducted?: number | null }
type Product = { id: string; stock: number | null; stock_managed?: boolean | null }
type Clinic = { id: string; name: string; clinic_code?: string | null }

export type DeliverableClinic = { clinicId: string; clinicName: string; orders: { orderId: string; itemIds: string[] }[]; itemCount: number }

const CLOSED = ["納品済み", "納品済", "キャンセル", "取消"]

export async function loadDeliverable(): Promise<DeliverableClinic[]> {
  const [o, items, products, clinics] = await Promise.all([
    fetchAllData("orders", "id,clinic_id,status,created_at", q => q.order("created_at").order("id")),
    fetchAll("order_items", "id,order_id,product_id,quantity,delivered_quantity,stock_deducted", q => q.order("id")),
    fetchAll("products", "id,stock,stock_managed", q => q.order("id")),
    fetchAll("clinics", "id,name,clinic_code", q => q.order("id")),
  ])
  const clinicById = new Map((clinics as unknown as Clinic[]).map(c => [c.id, c]))
  const orders = (o.data as unknown as Order[])
    .filter(x => !CLOSED.includes(x.status) && !isStockOrderClinic(clinicById.get(x.clinic_id)))
  const productById = new Map((products as unknown as Product[]).map(p => [p.id, p]))
  const itemsByOrder = new Map<string, Item[]>()
  for (const it of items as unknown as Item[]) {
    if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, [])
    itemsByOrder.get(it.order_id)!.push(it)
  }

  const used = new Map<string, number>()
  const result = new Map<string, DeliverableClinic>()
  for (const order of orders) {
    const ids: string[] = []
    for (const it of itemsByOrder.get(order.id) || []) {
      const p = it.product_id ? productById.get(it.product_id) : undefined
      if (!p || p.stock_managed === false) continue
      const need = remainingNeed(it)   // 0 は、すでに在庫を確保してある
      const u = used.get(p.id) || 0
      if (need > 0 && u + need > Number(p.stock || 0)) continue
      used.set(p.id, u + need)
      ids.push(it.id)
    }
    if (ids.length === 0) continue
    const c = result.get(order.clinic_id) || { clinicId: order.clinic_id, clinicName: clinicById.get(order.clinic_id)?.name || "(医院不明)", orders: [], itemCount: 0 }
    c.orders.push({ orderId: order.id, itemIds: ids })
    c.itemCount += ids.length
    result.set(order.clinic_id, c)
  }
  return Array.from(result.values()).sort((a, b) => a.clinicName.localeCompare(b.clinicName, "ja"))
}

export async function makePendingSlips(groups: DeliverableClinic[]): Promise<{ shipped: number; errors: string[] }> {
  const errors: string[] = []
  const targets: string[] = []
  for (const g of groups) {
    for (const o of g.orders) {
      const r = await splitOrderItems(o.orderId, o.itemIds)
      if (r.ok && r.orderId) targets.push(r.orderId)
      else errors.push(`${g.clinicName}：${r.error || "注文を分けられませんでした"}`)
    }
  }
  if (targets.length === 0) return { shipped: 0, errors }
  // 先に「価格未確定」の印を付ける（付けられないときは、納品書を作らない）
  const { error: fe } = await supabase.from("orders").update({ price_pending: true }).in("id", targets)
  if (fe) return { shipped: 0, errors: [...errors, "価格未確定の印を付けられなかったため、納品書は作っていません: " + fe.message] }
  const s = await shipOrders(targets)
  const failed = targets.filter(id => !s.shipped.includes(id))
  if (failed.length > 0) await supabase.from("orders").update({ price_pending: false }).in("id", failed)
  return { shipped: s.shipped.length, errors: [...errors, ...s.errors] }
}
