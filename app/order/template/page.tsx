"use client"

import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { supabase, fetchAll } from "@/lib/supabase"
import { romajiAlt } from "@/lib/romaji"
import { putCartHandoff } from "@/lib/cart-handoff"

type Template = { id: string; name: string }
type Item = { id: string; template_id: string; product_id: string; quantity: number; sort_no: number; product_name: string }
type Found = { id: string; name: string; product_code: string | null }

function nfkc(s: string) { return String(s || "").normalize("NFKC").toLowerCase() }
function kata(s: string) { return s.replace(/[ぁ-ん]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60)) }
function searchKey(s: string) { return kata(nfkc(s)) }

const C = { primary: "#059669", border: "#e5e7eb", sub: "#6b7280", text: "#111827", accent: "#ea580c" }
const btn = { padding: "8px 12px", borderRadius: 10, border: `1px solid ${C.border}`, background: "#fff", fontSize: 13, fontWeight: 700, cursor: "pointer" } as const

export default function TemplateOrderPage() {
  const router = useRouter()
  const [loading, setLoading] = useState(true)
  const [clinicId, setClinicId] = useState("")
  const [templates, setTemplates] = useState<Template[]>([])
  const [items, setItems] = useState<Item[]>([])
  const [openId, setOpenId] = useState("")
  const [newName, setNewName] = useState("")
  const [query, setQuery] = useState("")
  const [found, setFound] = useState<Found[]>([])
  const [allProducts, setAllProducts] = useState<Found[]>([])
  const [busy, setBusy] = useState(false)

  useEffect(() => { init() }, [])

  async function init() {
    const { data: u } = await supabase.auth.getUser()
    if (!u.user) { router.push("/login"); return }
    const { data: profile } = await supabase.from("profiles").select("role,clinic_id").eq("id", u.user.id).single()
    if (!profile) { router.push("/login"); return }
    if (profile.role === "admin") { router.push("/admin"); return }
    setClinicId(profile.clinic_id)
    await load()
    setLoading(false)
    fetchAll("products", "id,name,product_code", (q: any) => q.eq("active", true).order("name")).then((p: any) => setAllProducts((p as Found[]) || []))
  }

  async function load() {
    const { data: t } = await supabase.from("clinic_order_templates").select("id,name").order("created_at", { ascending: false })
    const list = (t as Template[]) || []
    setTemplates(list)
    if (list.length === 0) { setItems([]); return }
    const { data: it } = await supabase.from("clinic_order_template_items").select("id,template_id,product_id,quantity,sort_no,products(name)")
      .in("template_id", list.map((x) => x.id)).order("sort_no").order("id")
    setItems(((it as any[]) || []).map((r) => ({ ...r, product_name: r.products?.name || "(商品名なし)" })))
  }

  async function createTemplate() {
    const name = newName.trim()
    if (!name) { alert("テンプレート名を入力してください"); return }
    setBusy(true)
    const { data, error } = await supabase.from("clinic_order_templates").insert({ clinic_id: clinicId, name }).select("id").single()
    setBusy(false)
    if (error || !data) { alert("作成できませんでした: " + (error?.message || "")); return }
    setNewName("")
    await load()
    setOpenId(data.id)
  }

  async function renameTemplate(t: Template) {
    const name = prompt("新しい名前を入力してください", t.name)?.trim()
    if (!name || name === t.name) return
    const { error } = await supabase.from("clinic_order_templates").update({ name }).eq("id", t.id)
    if (error) { alert("名前を変えられませんでした: " + error.message); return }
    await load()
  }

  async function deleteTemplate(t: Template) {
    if (!confirm(`テンプレート「${t.name}」を削除しますか？`)) return
    const { error } = await supabase.from("clinic_order_templates").delete().eq("id", t.id)
    if (error) { alert("削除できませんでした: " + error.message); return }
    if (openId === t.id) setOpenId("")
    await load()
  }

  async function changeQty(it: Item, q: number) {
    if (q < 1) return
    setItems((prev) => prev.map((x) => x.id === it.id ? { ...x, quantity: q } : x))
    const { error } = await supabase.from("clinic_order_template_items").update({ quantity: q }).eq("id", it.id)
    if (error) { alert("数量を保存できませんでした: " + error.message); await load() }
  }

  async function removeItem(it: Item) {
    const { error } = await supabase.from("clinic_order_template_items").delete().eq("id", it.id)
    if (error) { alert("削除できませんでした: " + error.message); return }
    await load()
  }

  function search(q: string) {
    setQuery(q)
    const k = searchKey(q.trim())
    if (k.length < 2) { setFound([]); return }
    const alt = romajiAlt(q) ? searchKey(romajiAlt(q)!) : ""
    setFound(allProducts.filter((p) => { const t = searchKey(`${p.name} ${p.product_code || ""}`); return t.includes(k) || (!!alt && t.includes(alt)) }).slice(0, 20))
  }

  async function addProduct(tid: string, p: Found) {
    const mine = items.filter((x) => x.template_id === tid)
    if (mine.some((x) => x.product_id === p.id)) { alert("この商品は、すでに入っています"); return }
    const { error } = await supabase.from("clinic_order_template_items").insert({
      template_id: tid, product_id: p.id, quantity: 1, sort_no: mine.length + 1,
    })
    if (error) { alert("追加できませんでした: " + error.message); return }
    setQuery(""); setFound([])
    await load()
  }

  function orderWith(tid: string) {
    const mine = items.filter((x) => x.template_id === tid)
    if (mine.length === 0) { alert("このテンプレートには、商品が入っていません"); return }
    putCartHandoff(mine.map((x) => ({ productId: x.product_id, quantity: x.quantity })))
    router.push("/order?handoff=1")
  }

  if (loading) return <main style={{ padding: 24, textAlign: "center", color: C.sub }}>読み込み中…</main>

  return (
    <main style={{ maxWidth: 560, margin: "0 auto", padding: "16px 14px 60px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
        <button onClick={() => router.push("/menu")} style={btn}>← メニュー</button>
        <h1 style={{ fontSize: 18, fontWeight: 800, margin: 0 }}>📋 テンプレート注文</h1>
      </div>
      <p style={{ fontSize: 12, color: C.sub, margin: "0 0 14px", lineHeight: 1.6 }}>
        いつも注文する商品の組み合わせを登録しておくと、ワンタップでカートに入れられます。数量も、あらかじめ決めておけます。
        注文画面のカートからも、テンプレートに保存できます。
      </p>

      <div style={{ display: "flex", gap: 8, marginBottom: 16 }}>
        <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="新しいテンプレート名（例：月初の定期注文）"
          style={{ flex: 1, padding: "10px 12px", borderRadius: 10, border: `1.5px solid ${C.border}`, fontSize: 14, minWidth: 0 }} />
        <button onClick={createTemplate} disabled={busy} style={{ ...btn, background: C.primary, color: "#fff", border: "none" }}>＋ 作成</button>
      </div>

      {templates.length === 0 && (
        <p style={{ textAlign: "center", color: "#9ca3af", fontSize: 14, padding: 24 }}>テンプレートは、まだありません</p>
      )}

      {templates.map((t) => {
        const mine = items.filter((x) => x.template_id === t.id)
        const open = openId === t.id
        return (
          <div key={t.id} style={{ background: "#fff", border: `1px solid ${C.border}`, borderRadius: 14, marginBottom: 12, overflow: "hidden" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "12px 14px" }}>
              <button onClick={() => { setOpenId(open ? "" : t.id); setQuery(""); setFound([]) }}
                style={{ flex: 1, textAlign: "left", background: "none", border: "none", padding: 0, cursor: "pointer" }}>
                <div style={{ fontWeight: 800, fontSize: 15, color: C.text }}>{t.name}</div>
                <div style={{ fontSize: 12, color: C.sub }}>{mine.length}品目 {open ? "▲" : "▼"}</div>
              </button>
              <button onClick={() => orderWith(t.id)} style={{ ...btn, background: C.accent, color: "#fff", border: "none" }}>これで注文</button>
            </div>

            {open && (
              <div style={{ borderTop: `1px solid ${C.border}`, padding: "10px 14px 14px", background: "#fafafa" }}>
                {mine.length === 0 && <div style={{ fontSize: 13, color: "#9ca3af", padding: "6px 0" }}>商品を追加してください</div>}
                {mine.map((it) => (
                  <div key={it.id} style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 0", borderBottom: `1px solid ${C.border}` }}>
                    <div style={{ flex: 1, minWidth: 0, fontSize: 13, lineHeight: 1.4 }}>{it.product_name}</div>
                    <button onClick={() => changeQty(it, it.quantity - 1)} style={{ width: 28, height: 28, borderRadius: 8, border: `1px solid ${C.border}`, background: "#fff", cursor: "pointer" }}>−</button>
                    <span style={{ minWidth: 20, textAlign: "center", fontWeight: 700 }}>{it.quantity}</span>
                    <button onClick={() => changeQty(it, it.quantity + 1)} style={{ width: 28, height: 28, borderRadius: 8, border: `1px solid ${C.border}`, background: "#fff", cursor: "pointer" }}>＋</button>
                    <button onClick={() => removeItem(it)} aria-label="削除" style={{ border: "none", background: "none", color: "#ef4444", fontSize: 18, cursor: "pointer" }}>×</button>
                  </div>
                ))}

                <div style={{ marginTop: 12 }}>
                  <input value={query} onChange={(e) => search(e.target.value)} placeholder="🔍 商品名・コードで探して追加（2文字以上）"
                    style={{ width: "100%", padding: "10px 12px", borderRadius: 10, border: `1.5px solid ${C.border}`, fontSize: 14, boxSizing: "border-box" }} />
                  {found.length > 0 && (
                    <div style={{ background: "#fff", border: `1px solid ${C.border}`, borderRadius: 10, marginTop: 4, maxHeight: 220, overflowY: "auto" }}>
                      {found.map((p) => (
                        <button key={p.id} onClick={() => addProduct(t.id, p)}
                          style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 12px", border: "none", borderTop: `1px solid ${C.border}`, background: "#fff", fontSize: 13, cursor: "pointer" }}>
                          {p.name}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div style={{ display: "flex", gap: 8, marginTop: 14 }}>
                  <button onClick={() => renameTemplate(t)} style={btn}>✏️ 名前を変える</button>
                  <button onClick={() => deleteTemplate(t)} style={{ ...btn, color: "#dc2626", borderColor: "#fecaca", background: "#fef2f2" }}>🗑 削除</button>
                </div>
              </div>
            )}
          </div>
        )
      })}
    </main>
  )
}
