import { createClient } from "@supabase/supabase-js"
import { NextRequest, NextResponse } from "next/server"

// 納品書のQRから開く「受け取りの確認」。ログイン不要。推測できないトークンを持つ人だけが、その納品書を見て、受け取りを記録できる。
// 返すのは、医院名・納品日・商品名と数量だけ（金額は返さない）。

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

async function findSlip(token: string) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return { error: NextResponse.json({ error: "サーバー設定エラー" }, { status: 500 }) }
  if (!UUID.test(token)) return { error: NextResponse.json({ error: "この QR は使えません" }, { status: 404 }) }
  const db = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data: slip } = await db.from("delivery_slips").select("id,slip_number,clinic_id,delivered_on,received_at,receive_issue,receive_issue_at").eq("receive_token", token).maybeSingle()
  if (!slip) return { error: NextResponse.json({ error: "この QR の納品書が見つかりません" }, { status: 404 }) }
  return { db, slip }
}

export async function GET(_req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const r = await findSlip((await params).token)
  if (r.error) return r.error
  const { db, slip } = r
  const { data: orders } = await db.from("orders").select("id").eq("delivery_slip_id", slip.id)
  const ids = (orders || []).map(o => o.id)
  const { data: items } = ids.length ? await db.from("order_items").select("product_name,quantity").in("order_id", ids) : { data: [] }
  const { data: clinic } = await db.from("clinics").select("name").eq("id", slip.clinic_id).maybeSingle()
  return NextResponse.json({
    clinic: clinic?.name || "", number: slip.slip_number, deliveredOn: slip.delivered_on,
    receivedAt: slip.received_at, issue: slip.receive_issue,
    items: (items || []).map(i => ({ name: i.product_name, quantity: i.quantity })),
  }, { headers: { "Cache-Control": "no-store" } })
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const r = await findSlip((await params).token)
  if (r.error) return r.error
  const { db, slip } = r
  let body: { action?: string; text?: string }
  try { body = await req.json() } catch { return NextResponse.json({ error: "形式が不正です" }, { status: 400 }) }
  const now = new Date().toISOString()
  if (body.action === "received") {
    if (!slip.received_at) {
      const { error } = await db.from("delivery_slips").update({ received_at: now }).eq("id", slip.id)
      if (error) return NextResponse.json({ error: "記録できませんでした" }, { status: 500 })
    }
    return NextResponse.json({ ok: true })
  }
  if (body.action === "issue") {
    const text = String(body.text || "").trim().slice(0, 500)
    if (!text) return NextResponse.json({ error: "内容を入れてください" }, { status: 400 })
    const { error } = await db.from("delivery_slips").update({ receive_issue: text, receive_issue_at: now }).eq("id", slip.id)
    if (error) return NextResponse.json({ error: "記録できませんでした" }, { status: 500 })
    return NextResponse.json({ ok: true })
  }
  return NextResponse.json({ error: "形式が不正です" }, { status: 400 })
}
