import { supabase } from "@/lib/supabase"

export type ToothClinic = { name: string; address: string; phone: string }

// 発注書の行のうち、歯式図の注文から来た行の医院（納品先）を、発注書ごとに返す。読むだけ。
export async function toothClinicsByPo(items: { purchase_order_id: string; source_order_item_id?: string | null }[]): Promise<Map<string, ToothClinic[]>> {
  const out = new Map<string, ToothClinic[]>()
  const oiIds = Array.from(new Set(items.map(i => i.source_order_item_id).filter(Boolean))) as string[]
  if (oiIds.length === 0) return out
  const { data: ois } = await supabase.from("order_items").select("id,order_id").in("id", oiIds)
  const orderByOi = new Map((ois || []).map((x: any) => [x.id, x.order_id]))
  const orderIds = Array.from(new Set((ois || []).map((x: any) => x.order_id).filter(Boolean)))
  if (orderIds.length === 0) return out
  const { data: ords } = await supabase.from("orders").select("id,clinic_id,note").in("id", orderIds)
  const clinicByOrder = new Map((ords || []).filter((o: any) => String(o.note || "").startsWith("歯式図から作成") && o.clinic_id).map((o: any) => [o.id, o.clinic_id]))
  const clinicIds = Array.from(new Set(clinicByOrder.values()))
  if (clinicIds.length === 0) return out
  const { data: cls } = await supabase.from("clinics").select("*").in("id", clinicIds)
  const info = new Map((cls || []).map((c: any) => [c.id, {
    name: String(c.name || ""),
    address: [c.postal_code ? "〒" + c.postal_code : "", c.address || ""].filter(Boolean).join(" "),
    phone: String(c.phone || ""),
  }]))
  for (const it of items) {
    const cid = clinicByOrder.get(orderByOi.get(it.source_order_item_id || "") || "")
    const c = cid ? info.get(cid) : null
    if (!c) continue
    const list = out.get(it.purchase_order_id) || []
    if (!list.some(x => x.name === c.name)) list.push(c)
    out.set(it.purchase_order_id, list)
  }
  return out
}
