import { createClient } from "@supabase/supabase-js"
import { NextResponse } from "next/server"

// デモ環境だけで使う「パスワードなし」の管理者ログイン。
// 接続先がデモ用の Supabase のときしか動かない（本番・箱では 404）。
const DEMO_REF = "aurjsybkwfgmvddajctm"

export const dynamic = "force-dynamic"

export async function POST() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || ""
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url.startsWith(`https://${DEMO_REF}.supabase.co`)) return NextResponse.json({ error: "このページはデモ環境専用です" }, { status: 404 })
  if (!key) return NextResponse.json({ error: "サーバー設定エラー" }, { status: 500 })

  const db = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
  const { data: admin } = await db.from("profiles").select("id").eq("role", "admin").order("id").limit(1).maybeSingle()
  if (!admin) return NextResponse.json({ error: "管理者がいません" }, { status: 500 })
  const { data: user } = await db.auth.admin.getUserById(admin.id)
  const email = user?.user?.email
  if (!email) return NextResponse.json({ error: "管理者のメールがありません" }, { status: 500 })
  // メールは送らず、1回だけ使える合言葉を作る
  const { data, error } = await db.auth.admin.generateLink({ type: "magiclink", email })
  if (error || !data?.properties?.hashed_token) return NextResponse.json({ error: "ログインの準備に失敗しました" }, { status: 500 })
  return NextResponse.json({ token: data.properties.hashed_token })
}
