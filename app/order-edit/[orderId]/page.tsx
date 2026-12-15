"use client"

import { useEffect, useState } from "react"
import { useParams, useRouter } from "next/navigation"
import { applyProductSearch } from "@/lib/product-search"
import { supabase } from "@/lib/supabase"
import { ChevronLeft, Minus, Plus, Trash2, Package, ShoppingCart } from "lucide-react"
import { sortByInputOrder } from "@/lib/order-item-sort"

// ─── カラーパレット（注文画面と同じ） ───────────────────────
const C = {
  primary:    "#059669",
  primaryBg:  "#ecfdf5",
  primaryBdr: "#a7f3d0",
  accent:     "#ea580c",
  confirm:    "#dc2626",
  text:       "#111827",
  sub:        "#6b7280",
  border:     "#f3f4f6",
  borderMid:  "#e5e7eb",
  card:       "#ffffff",
  pageBg:     "#f8fafc",
}

export default function OrderEditPage() {
  const router  = useRouter()
  const params  = useParams()
  const orderId = params.orderId as string

  const [order,   setOrder]   = useState<any>(null)
  const [items,   setItems]   = useState<any[]>([])
  const [loading, setLoading] = useState(true)
  const [saving,  setSaving]  = useState(false)
  const [isAdmin, setIsAdmin] = useState(false)

  useEffect(() => { fetchOrder() }, [])
  useEffect(() => {
    supabase.auth.getSession().then(async ({ data: { session } }) => {
      if (!session) return
      const { data: profile } = await supabase.from("profiles").select("role").eq("id", session.user.id).single()
      setIsAdmin(profile?.role === "admin")
    })
  }, [])

  async function fetchOrder() {
    const { data: orderData } = await supabase
      .from("orders").select("*").eq("id", orderId).single()
    const { data: itemData } = await supabase
      .from("order_items").select("*").eq("order_id", orderId)
    setOrder(orderData)
    setItems(sortByInputOrder(itemData || []))
    setLoading(false)
  }

  async function recalculateTotal(updatedItems: any[]) {
    const total = updatedItems.reduce(
      (sum, item) => sum + Number(item.price || 0) * Number(item.quantity || 0), 0
    )
    await supabase.from("orders").update({ total_price: total }).eq("id", orderId)
    setOrder((prev: any) => ({ ...prev, total_price: total }))
  }

  function canEditNow() {
    if (!order) return false
    // 管理者は納品済み・キャンセル以外なら編集可能。医院側は注文受付中のみ（処理が始まった後の勝手な変更を防ぐため）
    if (isAdmin) return order.status !== "納品済み" && order.status !== "キャンセル"
    return order.status === "注文受付"
  }

  async function changeQuantity(item: any, type: "plus" | "minus") {
    if (!canEditNow()) {
      alert("この注文は編集できません")
      return
    }
    if (type === "minus" && Number(item.quantity || 0) <= 1 && !confirm(`「${item.product_name || "商品名なし"}」を注文から削除します。よろしいですか？`)) return
    setSaving(true)

    const newQuantity = type === "plus"
      ? Number(item.quantity || 0) + 1
      : Number(item.quantity || 0) - 1

    if (newQuantity <= 0) {
      await supabase.from("order_items").delete().eq("id", item.id)
      const updatedItems = items.filter((i) => i.id !== item.id)
      setItems(updatedItems)
      await recalculateTotal(updatedItems)
    } else {
      await supabase.from("order_items").update({ quantity: newQuantity }).eq("id", item.id)
      const updatedItems = items.map((i) =>
        i.id === item.id ? { ...i, quantity: newQuantity } : i
      )
      setItems(updatedItems)
      await recalculateTotal(updatedItems)
    }

    // 管理画面に修正あり（誰が直したか）を通知
    await tagEditNote()
    setSaving(false)
  }

  async function tagEditNote() {
    const tag = isAdmin ? "【担当者修正】" : "【医院修正】"
    const currentNote: string = order?.note || ""
    if (!currentNote.includes(tag)) {
      const newNote = tag + (currentNote ? " " + currentNote : "")
      await supabase.from("orders").update({ note: newNote }).eq("id", orderId)
      setOrder((prev: any) => ({ ...prev, note: newNote }))
    }
  }

  async function setQuantityDirect(item: any, val: string) {
    if (!canEditNow()) return
    if (val.trim() === "") return
    const q = Number(val)
    if (isNaN(q) || q < 0) return
    if (q === Number(item.quantity)) return
    if (q === 0 && !confirm(`「${item.product_name || "商品名なし"}」を注文から削除します（数量0）。よろしいですか？`)) return

    setSaving(true)
    if (q === 0) {
      await supabase.from("order_items").delete().eq("id", item.id)
      const updatedItems = items.filter((i) => i.id !== item.id)
      setItems(updatedItems)
      await recalculateTotal(updatedItems)
    } else {
      await supabase.from("order_items").update({ quantity: q }).eq("id", item.id)
      const updatedItems = items.map((i) => i.id === item.id ? { ...i, quantity: q } : i)
      setItems(updatedItems)
      await recalculateTotal(updatedItems)
    }

    await tagEditNote()
    setSaving(false)
  }

  // ─── 備考の編集 ───────────────────────────────────────────
  const [noteDraft, setNoteDraft] = useState<string | null>(null)
  const noteText = noteDraft ?? (order?.note || "")
  const noteDirty = noteDraft !== null && noteDraft !== (order?.note || "")

  async function saveNote() {
    if (!canEditNow() || noteDraft === null) return
    const tag = isAdmin ? "【担当者修正】" : "【医院修正】"
    let text = noteDraft.trim()
    if (!text.includes(tag)) text = tag + (text ? " " + text : "")
    setSaving(true)
    const { error } = await supabase.from("orders").update({ note: text }).eq("id", orderId)
    setSaving(false)
    if (error) { alert("備考の保存に失敗しました: " + error.message); return }
    setOrder((prev: any) => ({ ...prev, note: text }))
    setNoteDraft(null)
  }

  // ─── 商品違いの訂正（管理者のみ） ───────────────────────────
  const [swapItemId, setSwapItemId] = useState<string | null>(null)
  const [swapQuery, setSwapQuery]   = useState("")
  const [swapResults, setSwapResults] = useState<any[]>([])
  const [swapSearching, setSwapSearching] = useState(false)

  useEffect(() => {
    const q = swapQuery.trim().replace(/[%,()]/g, " ")
    if (!swapItemId || q.length < 1) { setSwapResults([]); return }
    const t = setTimeout(async () => {
      setSwapSearching(true)
      const { data } = await applyProductSearch(supabase.from("products")
        .select("id,name,product_code,manufacturer,price"), swapQuery)
        .order("name").limit(20)
      setSwapResults(data || [])
      setSwapSearching(false)
    }, 250)
    return () => clearTimeout(t)
  }, [swapQuery, swapItemId])

  // 商品名だけを書き換える（商品コードのひもづけは、そのまま）。「パソコン関係」のように、1つのコードで、商品名を行ごとに変えたいとき用
  async function renameItem(item: any) {
    const next = window.prompt("この行の商品名を入力してください（商品コードは、そのままです）", item.product_name || "")
    if (next === null) return
    const name = next.trim()
    if (!name || name === item.product_name) return
    setSaving(true)
    const { error } = await supabase.from("order_items").update({ product_name: name }).eq("id", item.id)
    if (error) { setSaving(false); alert("商品名の変更に失敗しました: " + error.message); return }
    setItems(items.map((i) => i.id === item.id ? { ...i, product_name: name } : i))
    await tagEditNote()
    setSaving(false)
  }

  async function swapProduct(item: any, p: any) {
    if (!canEditNow()) return
    if (item.product_id === p.id) { setSwapItemId(null); return }
    if (!confirm(`「${item.product_name || "商品名なし"}」を\n「${p.name}」に変更します。よろしいですか？`)) return
    setSaving(true)
    // 医院別単価があれば優先、無ければ商品の標準価格
    let price = Number(p.price || 0)
    if (order?.clinic_id) {
      const { data: cp } = await supabase.from("clinic_prices").select("unit_price")
        .eq("clinic_id", order.clinic_id).eq("product_id", p.id).maybeSingle()
      if (cp && cp.unit_price != null) price = Number(cp.unit_price)
    }
    const { error } = await supabase.from("order_items")
      .update({ product_id: p.id, product_name: p.name, price }).eq("id", item.id)
    if (error) { setSaving(false); alert("商品の変更に失敗しました: " + error.message); return }
    const updatedItems = items.map((i) => i.id === item.id ? { ...i, product_id: p.id, product_name: p.name, price } : i)
    setItems(updatedItems)
    await recalculateTotal(updatedItems)
    await tagEditNote()
    setSwapItemId(null); setSwapQuery(""); setSwapResults([])
    setSaving(false)
  }

  const totalPrice = items.reduce(
    (sum, i) => sum + Number(i.price || 0) * Number(i.quantity || 0), 0
  )
  const totalQty   = items.reduce((sum, i) => sum + Number(i.quantity || 0), 0)
  const editable   = canEditNow()
  // 管理者は注文管理へ、医院は注文履歴へ戻る（管理者が医院用の履歴画面に飛ばされてホームに戻される不具合の対策）
  const backPath   = isAdmin ? "/admin/orders" : "/history"

  // ─── ローディング ──────────────────────────────────────────
  if (loading) return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "60vh" }}>
      <div style={{ textAlign: "center" }}>
        <div style={{ width: 40, height: 40, border: "3px solid #e5e7eb", borderTopColor: C.primary, borderRadius: "50%", margin: "0 auto 12px", animation: "spin 0.8s linear infinite" }} />
        <p style={{ color: "#9ca3af", fontSize: 13, margin: 0 }}>読み込み中…</p>
      </div>
      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
    </div>
  )

  if (!order) return (
    <main style={{ padding: 20 }}>
      <p style={{ color: C.sub }}>注文が見つかりません。</p>
      <button onClick={() => router.push(backPath)} style={backBtnStyle}>
        <ChevronLeft size={15} color={C.primary} strokeWidth={2.5} />
        {isAdmin ? "注文管理へ戻る" : "注文履歴へ戻る"}
      </button>
    </main>
  )

  return (
    <main style={{
      maxWidth: 600, margin: "0 auto",
      background: C.pageBg, minHeight: "100vh",
      paddingBottom: 48,
    }}>
      <style>{`
        *, *::before, *::after { box-sizing: border-box; }
        @keyframes spin { to { transform: rotate(360deg); } }
        @keyframes fadeUp {
          from { opacity: 0; transform: translateY(6px); }
          to   { opacity: 1; transform: translateY(0); }
        }
      `}</style>

      {/* ── Stickyヘッダー ── */}
      <div style={{
        position: "sticky", top: 0, zIndex: 20,
        background: "#fff",
        borderBottom: `1px solid ${C.border}`,
        boxShadow: "0 1px 0 rgba(0,0,0,0.04)",
      }}>
        <div style={{ display: "flex", alignItems: "center", padding: "10px 14px", gap: 8 }}>
          <button onClick={() => router.push(backPath)} style={backBtnStyle}>
            <ChevronLeft size={15} color={C.primary} strokeWidth={2.5} />
            {isAdmin ? "注文管理" : "履歴"}
          </button>

          <span style={{
            flex: 1, textAlign: "center",
            fontSize: 15, fontWeight: 700, color: C.text,
            whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
          }}>
            注文内容を修正
          </span>

          {/* 右端：保存中インジケーター */}
          <div style={{ width: 60, display: "flex", justifyContent: "flex-end" }}>
            {saving && (
              <span style={{ fontSize: 11, color: C.sub }}>保存中…</span>
            )}
          </div>
        </div>
      </div>

      <div style={{ padding: "16px 16px 0" }}>

        {/* ── 注文情報カード ── */}
        <div style={{
          background: "#fff", borderRadius: 16,
          border: `1px solid ${C.borderMid}`,
          padding: "14px 16px", marginBottom: 14,
          boxShadow: "0 1px 6px rgba(0,0,0,0.04)",
          animation: "fadeUp 0.2s ease both",
        }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
              <ShoppingCart size={15} color={C.primary} strokeWidth={2} />
              <span style={{ fontSize: 13, fontWeight: 700, color: C.text }}>
                {order.delivery_number || "—"}
              </span>
            </div>
            <span style={{
              fontSize: 11, fontWeight: 700,
              padding: "3px 10px", borderRadius: 999,
              background: editable ? C.primaryBg : "#fef3c7",
              color: editable ? C.primary : "#92400e",
              border: `1px solid ${editable ? C.primaryBdr : "#fde68a"}`,
            }}>
              {order.status}
            </span>
          </div>

          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
            <span style={{ fontSize: 12, color: C.sub }}>合計（税抜）</span>
            <span style={{ fontSize: 22, fontWeight: 800, color: C.primary }}>
              ¥{totalPrice.toLocaleString()}
            </span>
          </div>

          {order.orderer_name && (
            <p style={{ margin: "6px 0 0", fontSize: 12, color: C.sub }}>
              注文者：{order.orderer_name}
            </p>
          )}
        </div>

        {/* ── 編集不可アラート ── */}
        {!editable && (
          <div style={{
            background: "#fff7ed", borderRadius: 12, border: "1px solid #fed7aa",
            padding: "11px 14px", marginBottom: 14, fontSize: 13, color: "#9a3412",
            fontWeight: 600,
          }}>
            ⚠️ この注文はすでに処理が開始されているため、変更できません。
          </div>
        )}

        {/* ── 商品リスト ── */}
        <div style={{
          background: "#fff", borderRadius: 16,
          border: `1px solid ${C.borderMid}`,
          overflow: "hidden",
          boxShadow: "0 1px 6px rgba(0,0,0,0.04)",
          marginBottom: 16,
          animation: "fadeUp 0.2s ease 0.05s both",
        }}>
          {/* リストヘッダー */}
          <div style={{
            display: "flex", alignItems: "center", justifyContent: "space-between",
            padding: "13px 16px",
            borderBottom: `1px solid ${C.border}`,
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Package size={14} color={C.sub} strokeWidth={2} />
              <span style={{ fontWeight: 700, fontSize: 14, color: C.text }}>商品</span>
              <span style={{ fontSize: 11, color: C.sub }}>{totalQty}点</span>
            </div>
          </div>

          {items.length === 0 ? (
            <div style={{ textAlign: "center", padding: "40px 20px", color: C.sub }}>
              <Package size={44} color="#e5e7eb" strokeWidth={1} />
              <p style={{ marginTop: 12, fontSize: 14 }}>商品がありません</p>
            </div>
          ) : (
            <div>
              {items.map((item, idx) => (
                <div key={item.id} style={{ borderBottom: idx < items.length - 1 ? `1px solid ${C.border}` : "none" }}>
                <div
                  style={{
                    display: "flex", alignItems: "center",
                    padding: "12px 16px",
                    gap: 12,
                  }}
                >
                  {/* 商品情報 */}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <p style={{
                      margin: 0, fontWeight: 700, fontSize: 14, color: C.text,
                      overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                    }}>
                      {item.product_name || "商品名なし"}
                    </p>
                    <div style={{ display: "flex", gap: 10, marginTop: 3, alignItems: "baseline" }}>
                      <span style={{ fontSize: 12, color: C.sub }}>
                        ¥{Number(item.price || 0).toLocaleString()} / 個
                      </span>
                      <span style={{ fontSize: 12, fontWeight: 700, color: C.primary }}>
                        小計 ¥{(Number(item.price || 0) * Number(item.quantity || 0)).toLocaleString()}
                      </span>
                    </div>
                  </div>

                  {/* 商品名だけの訂正（管理者のみ） */}
                  {editable && isAdmin && (
                    <button onClick={() => renameItem(item)} disabled={saving}
                      style={{ padding: "4px 8px", borderRadius: 6, border: "1px solid #d1d5db", background: "#fff", fontSize: 11, cursor: "pointer", marginRight: 4 }}
                      title="この行の商品名だけを書き換える">名前</button>
                  )}

                  {/* 商品違いの訂正（管理者のみ） */}
                  {editable && isAdmin && (
                    <button
                      onClick={() => { setSwapItemId(swapItemId === item.id ? null : item.id); setSwapQuery(""); setSwapResults([]) }}
                      disabled={saving}
                      style={{ ...qBtn, width: "auto", padding: "0 8px", fontSize: 11, fontWeight: 700, color: C.accent, flexShrink: 0 }}
                    >
                      商品変更
                    </button>
                  )}

                  {/* 数量コントロール */}
                  {editable ? (
                    <div style={{ display: "flex", gap: 4, alignItems: "center", flexShrink: 0 }}>
                      <button
                        onClick={() => changeQuantity(item, "minus")}
                        disabled={saving}
                        style={qBtn}
                      >
                        {item.quantity <= 1
                          ? <Trash2 size={13} color="#ef4444" strokeWidth={2} />
                          : <Minus size={13} color="#374151" strokeWidth={2} />
                        }
                      </button>
                      <input
                        type="number"
                        min="0"
                        key={item.id + "-" + item.quantity}
                        defaultValue={item.quantity}
                        onBlur={(e) => { const v = e.target.value; if (v.trim() === "") e.target.value = String(item.quantity); else setQuantityDirect(item, v) }}
                        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur() }}
                        disabled={saving}
                        style={{
                          width: 44, height: 36, textAlign: "center",
                          borderRadius: 8, border: `1.5px solid ${C.borderMid}`,
                          fontSize: 15, fontWeight: 700, color: C.text,
                          background: "#fff",
                        }}
                      />
                      <button
                        onClick={() => changeQuantity(item, "plus")}
                        disabled={saving}
                        style={qBtn}
                      >
                        <Plus size={13} color="#374151" strokeWidth={2} />
                      </button>
                    </div>
                  ) : (
                    <span style={{
                      fontSize: 15, fontWeight: 700, color: C.text,
                      minWidth: 32, textAlign: "center",
                    }}>
                      {item.quantity}
                    </span>
                  )}
                </div>
                {swapItemId === item.id && (
                  <div style={{ padding: "0 16px 14px" }}>
                    <input
                      type="text" autoComplete="off" value={swapQuery}
                      onChange={(e) => setSwapQuery(e.target.value)}
                      placeholder="正しい商品名・商品コードで検索"
                      style={{ width: "100%", height: 38, padding: "0 10px", borderRadius: 8, border: `1.5px solid ${C.borderMid}`, fontSize: 14 }}
                    />
                    {swapSearching && <p style={{ margin: "6px 0 0", fontSize: 12, color: C.sub }}>検索中…</p>}
                    {!swapSearching && swapQuery.trim() && swapResults.length === 0 && (
                      <p style={{ margin: "6px 0 0", fontSize: 12, color: C.sub }}>該当する商品がありません</p>
                    )}
                    {swapResults.map((p) => (
                      <button
                        key={p.id} onClick={() => swapProduct(item, p)} disabled={saving}
                        style={{ display: "block", width: "100%", textAlign: "left", padding: "9px 10px", marginTop: 4, borderRadius: 8, border: `1px solid ${C.borderMid}`, background: "#fff", cursor: "pointer" }}
                      >
                        <span style={{ fontSize: 13, fontWeight: 700, color: C.text }}>{p.name}</span>
                        <span style={{ display: "block", fontSize: 11, color: C.sub }}>
                          {p.product_code ? `#${p.product_code} ` : ""}{p.manufacturer || ""}　標準 ¥{Number(p.price || 0).toLocaleString()}
                        </span>
                      </button>
                    ))}
                    <p style={{ margin: "8px 0 0", fontSize: 11, color: C.sub }}>※ 数量はそのまま、単価は医院別単価（無ければ標準価格）に更新されます。</p>
                  </div>
                )}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* ── 備考 ── */}
        {(order.note || editable) && (
          <div style={{
            background: "#fff", borderRadius: 12,
            border: `1px solid ${C.borderMid}`,
            padding: "12px 14px", marginBottom: 16,
            animation: "fadeUp 0.2s ease 0.1s both",
          }}>
            <p style={{ margin: "0 0 4px", fontSize: 12, fontWeight: 700, color: C.sub }}>備考</p>
            {editable ? (
              <>
                <textarea
                  value={noteText}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  disabled={saving}
                  rows={3}
                  placeholder="備考を入力"
                  style={{ width: "100%", padding: "8px 10px", borderRadius: 8, border: `1.5px solid ${C.borderMid}`, fontSize: 14, lineHeight: 1.6, resize: "vertical" }}
                />
                <button
                  onClick={saveNote}
                  disabled={saving || !noteDirty}
                  style={{
                    marginTop: 8, padding: "9px 16px", borderRadius: 10, border: "none",
                    background: noteDirty ? C.primary : "#d1d5db", color: "#fff",
                    fontSize: 13, fontWeight: 700, cursor: noteDirty ? "pointer" : "default",
                  }}
                >
                  備考を保存
                </button>
              </>
            ) : (
              <p style={{ margin: 0, fontSize: 13, color: C.text, lineHeight: 1.6 }}>{order.note}</p>
            )}
          </div>
        )}

        {/* ── 戻るボタン ── */}
        <button
          onClick={() => router.push(backPath)}
          style={{
            width: "100%", padding: 14, borderRadius: 14,
            background: "#fff", color: C.sub,
            border: `1.5px solid ${C.borderMid}`,
            fontSize: 14, fontWeight: 700, cursor: "pointer",
            display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
          }}
        >
          <ChevronLeft size={15} color={C.sub} strokeWidth={2.5} />
          {isAdmin ? "注文管理へ戻る" : "注文履歴へ戻る"}
        </button>
      </div>
    </main>
  )
}

// ── スタイル定数 ───────────────────────────────────────────
const qBtn: React.CSSProperties = {
  width: 36, height: 36, borderRadius: 8,
  border: "1.5px solid #e5e7eb", background: "#f9fafb",
  cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center",
}

const backBtnStyle: React.CSSProperties = {
  display: "flex", alignItems: "center", gap: 3,
  padding: "8px 12px", borderRadius: 10,
  background: "#ecfdf5", border: "1.5px solid #a7f3d0",
  color: "#059669", fontSize: 13, fontWeight: 700,
  cursor: "pointer", flexShrink: 0, whiteSpace: "nowrap",
}
