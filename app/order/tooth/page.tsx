"use client"

import { useEffect, useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { supabase } from "@/lib/supabase"
import { putCartHandoff } from "@/lib/cart-handoff"

type Template = { id: string; name: string }
type TemplateItem = { position: string; product_id: string | null; product_name: string | null }

const UPPER_R = [8, 7, 6, 5, 4, 3, 2, 1].map((n) => `U${n}R`)
const UPPER_L = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `U${n}L`)
const LOWER_R = [8, 7, 6, 5, 4, 3, 2, 1].map((n) => `L${n}R`)
const LOWER_L = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `L${n}L`)

function positionLabel(pos: string): string {
  const arch = pos[0] === "U" ? "上" : "下"
  const side = pos[pos.length - 1] === "R" ? "右" : "左"
  return `${arch}顎${side}${pos.slice(1, -1)}`
}

const C = { primary: "#059669", border: "#e5e7eb", sub: "#6b7280", text: "#111827", accent: "#ea580c" }

export default function ToothOrderPage() {
  const router = useRouter()
  const [loading, setLoading] = useState(true)
  const [templates, setTemplates] = useState<Template[]>([])
  const [templateId, setTemplateId] = useState("")
  const [items, setItems] = useState<TemplateItem[]>([])
  const [qty, setQty] = useState<Record<string, number>>({})

  useEffect(() => { init() }, [])

  async function init() {
    const { data: u } = await supabase.auth.getUser()
    if (!u.user) { router.push("/login"); return }
    const { data: profile } = await supabase.from("profiles").select("role").eq("id", u.user.id).single()
    if (!profile) { router.push("/login"); return }
    if (profile.role === "admin") { router.push("/admin/tooth-chart"); return }
    const { data } = await supabase.from("tooth_chart_templates").select("id,name").order("name")
    const list = (data as Template[]) || []
    setTemplates(list)
    if (list.length === 1) setTemplateId(list[0].id)
    setLoading(false)
  }

  useEffect(() => {
    setQty({})
    if (!templateId) { setItems([]); return }
    supabase.from("tooth_chart_template_items").select("position,product_id,product_name").eq("template_id", templateId)
      .then(({ data }) => setItems((data as TemplateItem[]) || []))
  }, [templateId])

  const byPos = useMemo(() => new Map(items.map((i) => [i.position, i])), [items])

  function tap(pos: string) {
    const it = byPos.get(pos)
    if (!it?.product_id) return
    setQty((prev) => ({ ...prev, [pos]: (prev[pos] || 0) + 1 }))
  }
  function dec(pos: string) {
    setQty((prev) => {
      const n = (prev[pos] || 0) - 1
      const next = { ...prev }
      if (n <= 0) delete next[pos]; else next[pos] = n
      return next
    })
  }
  function remove(pos: string) {
    setQty((prev) => { const next = { ...prev }; delete next[pos]; return next })
  }

  const selected = Object.entries(qty)
  const totalQty = selected.reduce((s, [, q]) => s + q, 0)

  function toCart() {
    if (selected.length === 0) return
    const merged = new Map<string, number>()
    for (const [pos, q] of selected) {
      const pid = byPos.get(pos)?.product_id
      if (pid) merged.set(pid, (merged.get(pid) || 0) + q)
    }
    putCartHandoff([...merged.entries()].map(([productId, quantity]) => ({ productId, quantity })))
    router.push("/order?handoff=1")
  }

  function Row({ positions }: { positions: string[] }) {
    return (
      <div style={{ display: "flex", gap: 3 }}>
        {positions.map((pos) => {
          const it = byPos.get(pos)
          const assigned = !!it?.product_id
          const q = qty[pos] || 0
          return (
            <button key={pos} onClick={() => tap(pos)} disabled={!assigned}
              title={positionLabel(pos) + (assigned ? "" : "（商品なし）")}
              style={{
                width: 20, height: 36, borderRadius: 6, fontSize: 11, fontWeight: 700, padding: 0,
                border: `1.5px solid ${q ? C.primary : assigned ? "#d1d5db" : "#eef0f2"}`,
                background: q ? C.primary : assigned ? "#fff" : "#f3f4f6",
                color: q ? "#fff" : assigned ? C.text : "#c4c8ce",
                cursor: assigned ? "pointer" : "default", lineHeight: 1.1,
              }}>
              {pos.slice(1, -1)}
              {q > 0 && <div style={{ fontSize: 8 }}>×{q}</div>}
            </button>
          )
        })}
      </div>
    )
  }

  if (loading) return <main style={{ padding: 24, textAlign: "center", color: C.sub }}>読み込み中…</main>

  return (
    <main style={{ maxWidth: 560, margin: "0 auto", padding: "16px 14px 120px", fontFamily: "inherit" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
        <button onClick={() => router.push("/menu")} style={{ padding: "8px 12px", borderRadius: 10, border: `1px solid ${C.border}`, background: "#fff", fontSize: 13, fontWeight: 700, cursor: "pointer" }}>← メニュー</button>
        <h1 style={{ fontSize: 18, fontWeight: 800, margin: 0 }}>🦷 歯式図注文</h1>
      </div>

      {templates.length === 0 ? (
        <p style={{ color: C.sub, fontSize: 14, textAlign: "center", padding: 24 }}>
          歯式図で注文できる商品は、まだ登録されていません。担当者にお問い合わせください。
        </p>
      ) : (
        <>
          <label style={{ fontSize: 12, fontWeight: 700, color: C.sub }}>① 商品の種類を選ぶ</label>
          <select value={templateId} onChange={(e) => setTemplateId(e.target.value)}
            style={{ width: "100%", padding: "11px 12px", borderRadius: 10, border: `1.5px solid ${C.border}`, fontSize: 15, margin: "4px 0 16px", background: "#fff" }}>
            <option value="">選択してください</option>
            {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>

          {templateId && (
            <>
              <label style={{ fontSize: 12, fontWeight: 700, color: C.sub }}>② 歯をタップ（タップするたびに +1本）</label>
              <div style={{ background: "#fff", border: `1px solid ${C.border}`, borderRadius: 14, padding: "14px 6px", margin: "4px 0 16px", overflowX: "auto" }}>
                <div style={{ textAlign: "center", fontSize: 11, fontWeight: 700, color: C.sub, marginBottom: 4 }}>上顎</div>
                <div style={{ display: "flex", justifyContent: "center", gap: 6, marginBottom: 10 }}>
                  <Row positions={UPPER_R} /><div style={{ width: 1, background: "#d1d5db" }} /><Row positions={UPPER_L} />
                </div>
                <div style={{ display: "flex", justifyContent: "center", gap: 6 }}>
                  <Row positions={LOWER_R} /><div style={{ width: 1, background: "#d1d5db" }} /><Row positions={LOWER_L} />
                </div>
                <div style={{ textAlign: "center", fontSize: 11, fontWeight: 700, color: C.sub, marginTop: 4 }}>下顎</div>
                <p style={{ fontSize: 10, color: "#9ca3af", textAlign: "center", margin: "10px 0 0" }}>
                  白＝注文できる歯　グレー＝商品なし　緑＝選択中（左が患者さんの右側）
                </p>
              </div>

              <label style={{ fontSize: 12, fontWeight: 700, color: C.sub }}>③ 選んだ商品（{selected.length}種類・{totalQty}本）</label>
              <div style={{ background: "#fff", border: `1px solid ${C.border}`, borderRadius: 14, marginTop: 4, overflow: "hidden" }}>
                {selected.length === 0 ? (
                  <div style={{ padding: 22, textAlign: "center", color: "#9ca3af", fontSize: 13 }}>歯をタップして選んでください</div>
                ) : selected.map(([pos, q]) => (
                  <div key={pos} style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderTop: `1px solid ${C.border}` }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 11, fontWeight: 700, color: C.primary }}>{positionLabel(pos)}</div>
                      <div style={{ fontSize: 13, color: C.text, lineHeight: 1.4 }}>{byPos.get(pos)?.product_name}</div>
                    </div>
                    <button onClick={() => dec(pos)} style={{ width: 30, height: 30, borderRadius: 8, border: `1px solid ${C.border}`, background: "#fff", fontSize: 16, cursor: "pointer" }}>−</button>
                    <span style={{ minWidth: 20, textAlign: "center", fontWeight: 700 }}>{q}</span>
                    <button onClick={() => tap(pos)} style={{ width: 30, height: 30, borderRadius: 8, border: `1px solid ${C.border}`, background: "#fff", fontSize: 16, cursor: "pointer" }}>＋</button>
                    <button onClick={() => remove(pos)} aria-label="削除" style={{ border: "none", background: "none", color: "#ef4444", fontSize: 18, cursor: "pointer" }}>×</button>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {selected.length > 0 && (
        <div style={{ position: "fixed", left: 0, right: 0, bottom: 0, background: "#fff", borderTop: `1px solid ${C.border}`, padding: "12px 14px", boxShadow: "0 -4px 16px rgba(0,0,0,0.06)" }}>
          <button onClick={toCart} style={{ display: "block", width: "100%", maxWidth: 560, margin: "0 auto", padding: 15, borderRadius: 14, background: C.accent, color: "#fff", border: "none", fontSize: 16, fontWeight: 700, cursor: "pointer" }}>
            カートに入れて注文へ（{totalQty}本）→
          </button>
        </div>
      )}
    </main>
  )
}
