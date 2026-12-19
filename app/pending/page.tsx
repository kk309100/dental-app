"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { supabase } from "@/lib/supabase"
import { sortByInputOrder } from "@/lib/order-item-sort"

type Line = { id: string; name: string; qty: number; remain: number; state: string; waiting: boolean }
type OrderBlock = { id: string; number: string; date: string; status: string; lines: Line[] }

const DONE = new Set(["納品済み", "納品済", "キャンセル", "取消"])
const C = { primary: "#059669", border: "#e5e7eb", sub: "#6b7280", text: "#111827" }

function orderStatusLabel(status: string) {
  if (status === "注文受付") return "注文受付"
  if (status === "確認中") return "処理中"
  if (status === "準備中") return "出荷準備中"
  if (status === "キャンセル申請中") return "キャンセル申請中"
  return status || "注文受付"
}

export default function PendingPage() {
  const router = useRouter()
  const [loading, setLoading] = useState(true)
  const [blocks, setBlocks] = useState<OrderBlock[]>([])
  const [error, setError] = useState("")

  useEffect(() => { init() }, [])

  async function init() {
    const { data: u } = await supabase.auth.getUser()
    if (!u.user) { router.push("/login"); return }
    const { data: profile } = await supabase.from("profiles").select("role,clinic_id").eq("id", u.user.id).single()
    if (!profile) { router.push("/login"); return }
    if (profile.role === "admin") { router.push("/admin"); return }

    const { data: orders, error: oe } = await supabase.from("orders").select("id,delivery_number,status,created_at")
      .eq("clinic_id", profile.clinic_id).order("created_at", { ascending: false }).limit(200)
    if (oe) { setError("読み込めませんでした: " + oe.message); setLoading(false); return }
    const open = ((orders as any[]) || []).filter((o) => !DONE.has(String(o.status || "")))
    if (open.length === 0) { setBlocks([]); setLoading(false); return }

    const { data: items, error: ie } = await supabase.from("order_items")
      .select("id,order_id,product_name,quantity,delivered_quantity,backorder_quantity,purchase_status,sort_no")
      .in("order_id", open.map((o) => o.id)).order("sort_no", { ascending: true, nullsFirst: false }).order("id")
    if (ie) { setError("読み込めませんでした: " + ie.message); setLoading(false); return }

    const out: OrderBlock[] = []
    for (const o of open) {
      const mine = sortByInputOrder(((items as any[]) || []).filter((i) => i.order_id === o.id))
      const lines: Line[] = []
      for (const i of mine) {
        const qty = Number(i.quantity || 0)
        const remain = qty - Number(i.delivered_quantity || 0)
        if (remain <= 0) continue
        const waiting = Number(i.backorder_quantity || 0) > 0 || i.purchase_status === "発注済み"
        lines.push({ id: i.id, name: i.product_name || "(商品名なし)", qty, remain, waiting, state: waiting ? "入荷待ち" : orderStatusLabel(o.status) })
      }
      if (lines.length > 0) {
        out.push({ id: o.id, number: o.delivery_number || "", date: String(o.created_at || "").slice(0, 10).replace(/-/g, "/"), status: orderStatusLabel(o.status), lines })
      }
    }
    setBlocks(out)
    setLoading(false)
  }

  const total = blocks.reduce((s, b) => s + b.lines.length, 0)
  const waitingCount = blocks.reduce((s, b) => s + b.lines.filter((l) => l.waiting).length, 0)

  return (
    <main style={{ maxWidth: 560, margin: "0 auto", padding: "16px 14px 60px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
        <button onClick={() => router.push("/menu")} style={{ padding: "8px 12px", borderRadius: 10, border: `1px solid ${C.border}`, background: "#fff", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>← メニュー</button>
        <h1 style={{ fontSize: 18, fontWeight: 800, margin: 0 }}>📦 未入荷（お届け待ち）</h1>
      </div>

      {loading ? (
        <p style={{ textAlign: "center", color: C.sub, padding: 24 }}>読み込み中…</p>
      ) : error ? (
        <p style={{ textAlign: "center", color: "#dc2626", padding: 24 }}>{error}</p>
      ) : blocks.length === 0 ? (
        <div style={{ textAlign: "center", padding: "40px 16px", color: C.sub }}>
          <div style={{ fontSize: 40, marginBottom: 8 }}>✅</div>
          <div style={{ fontWeight: 700, color: C.text }}>お届け待ちの商品は、ありません</div>
          <div style={{ fontSize: 13, marginTop: 4 }}>ご注文の商品は、すべて納品済みです。</div>
        </div>
      ) : (
        <>
          <div style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 12, padding: "12px 14px", marginBottom: 14, fontSize: 14, lineHeight: 1.6 }}>
            まだ届いていない商品は、<b>{total}品</b>です。{waitingCount > 0 && <>うち<b>{waitingCount}品</b>は、入荷待ちです。</>}
          </div>
          {blocks.map((b) => (
            <div key={b.id} style={{ background: "#fff", border: `1px solid ${C.border}`, borderRadius: 14, marginBottom: 12, overflow: "hidden" }}>
              <div style={{ padding: "10px 14px", background: "#f9fafb", borderBottom: `1px solid ${C.border}` }}>
                <div style={{ fontWeight: 800, fontSize: 14 }}>{b.number || "(納品書番号なし)"}</div>
                <div style={{ fontSize: 12, color: C.sub }}>{b.date}　注文の状態：{b.status}</div>
              </div>
              {b.lines.map((l) => (
                <div key={l.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderTop: `1px solid ${C.border}` }}>
                  <div style={{ flex: 1, minWidth: 0, fontSize: 13, lineHeight: 1.4 }}>{l.name}</div>
                  <div style={{ textAlign: "right", flex: "none" }}>
                    <div style={{ fontSize: 13, fontWeight: 700 }}>{l.remain}個{l.remain !== l.qty ? `（注文${l.qty}個）` : ""}</div>
                    <span style={{ fontSize: 11, fontWeight: 700, padding: "1px 8px", borderRadius: 999, background: l.waiting ? "#fef3c7" : "#ecfdf5", color: l.waiting ? "#92400e" : "#065f46" }}>{l.state}</span>
                  </div>
                </div>
              ))}
            </div>
          ))}
          <p style={{ fontSize: 11, color: "#9ca3af", lineHeight: 1.6 }}>
            「入荷待ち」は、メーカー等から取り寄せ中の商品です。お急ぎの場合は、担当者にお問い合わせください。
          </p>
        </>
      )}
    </main>
  )
}
