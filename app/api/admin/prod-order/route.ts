import { createClient } from "@supabase/supabase-js"
import { NextRequest, NextResponse } from "next/server"

// 本番の注文番号から、その注文の明細を読み、この環境（箱）の商品に当てはめて返す。読むだけ（本番にも箱にも書き込まない）。管理者のみ。
// 必要な環境変数（箱の Vercel に登録）: PROD_SUPABASE_URL, PROD_SUPABASE_SERVICE_ROLE_KEY

const opts = { auth: { autoRefreshToken: false, persistSession: false } }

export async function GET(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  const prodUrl = process.env.PROD_SUPABASE_URL
  const prodKey = process.env.PROD_SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) return NextResponse.json({ error: "サーバー設定エラー（環境変数未設定）" }, { status: 500 })
  if (!prodUrl || !prodKey) return NextResponse.json({ error: "本番を読む設定（PROD_SUPABASE_URL / PROD_SUPABASE_SERVICE_ROLE_KEY）が、まだ登録されていません" }, { status: 500 })
  if (prodUrl.replace(/\/+$/, "") === url.replace(/\/+$/, "")) return NextResponse.json({ error: "この画面は本番そのものです（本番から読む必要はありません）" }, { status: 400 })

  const token = (request.headers.get("Authorization") ?? "").replace("Bearer ", "").trim()
  if (!token) return NextResponse.json({ error: "認証エラー（トークンなし）" }, { status: 401 })
  const box = createClient(url, key, opts)
  const { data: { user }, error: authError } = await box.auth.getUser(token)
  if (authError || !user) return NextResponse.json({ error: "認証エラー（無効なトークン）" }, { status: 401 })
  const { data: profile } = await box.from("profiles").select("role").eq("id", user.id).single()
  if (profile?.role !== "admin") return NextResponse.json({ error: "権限がありません" }, { status: 403 })

  const no = (request.nextUrl.searchParams.get("no") ?? "").normalize("NFKC").trim().replace(/\s+/g, "")
  if (!no) return NextResponse.json({ error: "注文番号を入れてください" }, { status: 400 })

  const prod = createClient(prodUrl, prodKey, opts)
  const { data: orders, error: oe } = await prod.from("orders").select("id,clinic_id,note,delivery_number").eq("delivery_number", no).limit(2)
  if (oe) return NextResponse.json({ error: "本番の読み取りに失敗しました: " + oe.message }, { status: 502 })
  if (!orders || orders.length === 0) return NextResponse.json({ error: `本番に、注文番号「${no}」の注文が見つかりません` }, { status: 404 })
  const order = orders[0]

  const { data: items, error: ie } = await prod.from("order_items").select("*").eq("order_id", order.id)
  if (ie) return NextResponse.json({ error: "本番の明細の読み取りに失敗しました: " + ie.message }, { status: 502 })
  const { data: pc } = order.clinic_id ? await prod.from("clinics").select("name").eq("id", order.clinic_id).maybeSingle() : { data: null }

  // 本番の商品 → 箱の商品（同じID → 同じ商品コード → 同じ名前 の順で探す）
  const prodIds = Array.from(new Set((items ?? []).map(i => i.product_id).filter(Boolean))) as string[]
  const { data: prodProducts } = prodIds.length ? await prod.from("products").select("id,name,product_code").in("id", prodIds) : { data: [] }
  const pp = new Map((prodProducts ?? []).map(p => [p.id, p]))
  const { data: sameId } = prodIds.length ? await box.from("products").select("id").in("id", prodIds) : { data: [] }
  const boxIds = new Set((sameId ?? []).map(p => p.id))

  const rows = []
  for (const it of (items ?? []).sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")))) {
    let productId: string | null = null
    const src = it.product_id ? pp.get(it.product_id) : null
    if (it.product_id && boxIds.has(it.product_id)) productId = it.product_id
    if (!productId && src?.product_code) {
      const { data } = await box.from("products").select("id").eq("product_code", src.product_code).limit(2)
      if (data && data.length === 1) productId = data[0].id
    }
    const name = String(it.product_name ?? src?.name ?? "")
    if (!productId && name) {
      const { data } = await box.from("products").select("id").eq("name", name).limit(2)
      if (data && data.length === 1) productId = data[0].id
    }
    rows.push({ product_id: productId, product_name: name, quantity: Number(it.quantity) || 1, price: Number(it.price ?? it.unit_price) || 0, note: it.note ?? undefined })
  }

  // 医院も、名前が同じものが箱にあれば返す
  let clinicId: string | null = null
  if (pc?.name) {
    const { data } = await box.from("clinics").select("id").eq("name", pc.name).limit(2)
    if (data && data.length === 1) clinicId = data[0].id
  }
  return NextResponse.json({ deliveryNumber: no, clinicName: pc?.name ?? null, clinicId, note: order.note ?? null, rows })
}
