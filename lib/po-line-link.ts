// 発注書の1行が、どの医院のどの注文の分かを調べる。
// 手がかりは source_order_item_id と、備考の「[医院名] 注文 xxxxxxxx 明細yyyyyyyy」。
import { fetchAll } from "@/lib/supabase"
import { isStockOrderClinic } from "@/lib/stock-order-clinic"

export type LinkOrder = { id: string; clinic_id: string; status: string; delivery_number: string | null }
export type LinkIndex = {
  orderByItem: Map<string, LinkOrder>   // 注文明細IDの先頭8桁 → 注文
  orderById: Map<string, LinkOrder>     // 注文IDの先頭8桁 → 注文
  clinicName: Map<string, string>
}
export type PoLineLink =
  | { kind: "clinic"; clinic: string; orderId: string; number: string; status: string; cancelled: boolean }
  | { kind: "stock" }
  | { kind: "quote"; clinic: string }
  | { kind: "missing"; clinic: string }   // 紐づけの記録はあるのに、注文が見つからない
  | { kind: "none" }

export function buildLinkIndex(orders: LinkOrder[], items: { id: string; order_id: string }[], clinics: { id: string; name: string }[]): LinkIndex {
  const byFullId = new Map(orders.map(o => [o.id, o]))
  const orderByItem = new Map<string, LinkOrder>()
  for (const it of items) {
    const o = byFullId.get(it.order_id)
    if (o) orderByItem.set(it.id.slice(0, 8), o)
  }
  return { orderByItem, orderById: new Map(orders.map(o => [o.id.slice(0, 8), o])), clinicName: new Map(clinics.map(c => [c.id, c.name])) }
}

export async function loadLinkIndex(): Promise<LinkIndex> {
  const [orders, items, clinics] = await Promise.all([
    fetchAll("orders", "id,clinic_id,status,delivery_number", q => q.order("id")),
    fetchAll("order_items", "id,order_id", q => q.order("id")),
    fetchAll("clinics", "id,name", q => q.order("id")),
  ])
  return buildLinkIndex(orders as unknown as LinkOrder[], items as unknown as { id: string; order_id: string }[], clinics as unknown as { id: string; name: string }[])
}

export function describePoLine(line: { note: string | null; source_order_item_id?: string | null }, index: LinkIndex): PoLineLink {
  const note = String(line.note || "")
  const noteClinic = note.match(/^\[(.+?)\]/)?.[1] || ""
  const itemKey = (line.source_order_item_id?.slice(0, 8) || note.match(/明細([0-9a-f]{8})/i)?.[1] || "").toLowerCase()
  const orderKey = (note.match(/注文\s+([0-9a-f]{8})/i)?.[1] || "").toLowerCase()
  if (noteClinic && isStockOrderClinic({ name: noteClinic })) return { kind: "stock" }
  if (/\]\s*見積/.test(note)) return { kind: "quote", clinic: noteClinic }
  if (!itemKey && !orderKey) return { kind: "none" }
  // 明細の記録があるときは、明細で確かめる（注文から商品が消えた場合も、気づけるように）
  const order = itemKey ? index.orderByItem.get(itemKey) : index.orderById.get(orderKey)
  if (!order) return { kind: "missing", clinic: noteClinic }
  const clinic = index.clinicName.get(order.clinic_id) || noteClinic || "(医院不明)"
  if (isStockOrderClinic({ name: clinic })) return { kind: "stock" }
  return { kind: "clinic", clinic, orderId: order.id, number: order.delivery_number || order.id.slice(0, 8), status: order.status, cancelled: order.status === "キャンセル" || order.status === "取消" }
}
