// 納品書の受け取り確認QRに使うトークンを用意する。
// 納品済みなのに「納品書の記録（delivery_slips）」がない注文には、ここで記録を作って結び付ける（在庫や金額は変えない）。
// 納品前の注文には作らない（出荷のときに記録が作り直され、印刷したQRが使えなくなるため）。
import { supabase, fetchInChunks } from "@/lib/supabase"

type O = { id: string; clinic_id: string; status?: string | null; delivery_slip_id?: string | null; delivered_at?: string | null; created_at: string; total_price?: number | null }

// orders の delivery_slip_id を書き換え、「納品書ID → トークン」を返す
export async function ensureReceiveTokens(orders: O[], mergeByClinic = false): Promise<Map<string, string>> {
  const groups = new Map<string, O[]>()
  for (const o of orders) {
    if (o.delivery_slip_id || !o.clinic_id || !["納品済み", "納品済"].includes(o.status || "")) continue
    const key = mergeByClinic ? o.clinic_id : o.id
    groups.set(key, [...(groups.get(key) || []), o])
  }
  for (const group of groups.values()) {
    const ids = group.map(o => o.id)
    const date = (group[0].delivered_at || group[0].created_at).slice(0, 10)
    const { data: slip } = await supabase.from("delivery_slips").insert({
      slip_number: `DS-${date.replace(/-/g, "")}-Q${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
      clinic_id: group[0].clinic_id, delivered_on: date,
      total_amount: group.reduce((s, o) => s + Number(o.total_price || 0), 0),
      status: "出荷済",
    }).select("id").single()
    if (!slip) continue
    await supabase.from("orders").update({ delivery_slip_id: slip.id }).in("id", ids).is("delivery_slip_id", null)
    const { data: now } = await supabase.from("orders").select("id,delivery_slip_id").in("id", ids)
    for (const o of group) o.delivery_slip_id = now?.find(x => x.id === o.id)?.delivery_slip_id || null
  }
  const slipIds = Array.from(new Set(orders.map(o => o.delivery_slip_id).filter(Boolean))) as string[]
  if (slipIds.length === 0) return new Map()
  const t = await fetchInChunks("delivery_slips", "id,receive_token", "id", slipIds)
  return new Map(((t.data || []) as { id: string; receive_token: string }[]).map(x => [x.id, x.receive_token]))
}
