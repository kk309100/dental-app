"use client"

import { deletePoLogged, linkedOrderWarning } from "@/lib/po-delete-log"
import { logOp } from "@/lib/op-log"
import { rememberDefaultSupplier } from "@/lib/po-pool"
import { use, useEffect, useState } from "react"
import { cancelPoLineReceipt, receiveAllPoRemaining, countPoRemaining } from "@/lib/po-receipt"
import { romajiAlt } from "@/lib/romaji"
import { clearPoChanged } from "@/lib/po-change-log"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { supabase, fetchAll } from "@/lib/supabase"
import { fmtYen, parseDbDate } from "@/lib/invoice"
import { COMPANY } from "@/lib/company"
import Seal from "@/app/components/Seal"

type PO = {
  id: string; po_number: string | null; supplier_id: string | null; status: string
  ordered_at: string | null; expected_at: string | null; total_amount: number | null
  note: string | null; sent_method: string | null; sent_at: string | null; change_log?: string | null
}
type Item = {
  id: string; purchase_order_id: string; product_id: string | null; product_name: string | null
  quantity: number; unit_price: number; received_quantity: number | null; note: string | null
}
type Supplier = { id: string; name: string; address: string | null; phone: string | null; fax: string | null; contact: string | null }
type SupplierOption = { id: string; name: string }
type ProductOption = { id: string; name: string; product_code: string | null; manufacturer: string | null; cost: number | null }

// 半角/全角・カナひらがな統一の検索キー
function searchKey(s: string) {
  return String(s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60))
}

export default function POPage({ params }: { params: Promise<{ poId: string }> }) {
  const { poId } = use(params)
  const router = useRouter()
  const [po, setPo] = useState<PO | null>(null)
  const [items, setItems] = useState<Item[]>([])
  const [supplier, setSupplier] = useState<Supplier | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState("")
  const [receivingIds, setReceivingIds] = useState<Set<string>>(new Set())  // 行ごとの入荷処理中ロック
  const [showPrices, setShowPrices] = useState(false)  // 価格表示トグル（デフォルトは非表示。仕入先に伝えない方針）
  const [editMode, setEditMode] = useState(false)
  const [allSuppliers, setAllSuppliers] = useState<SupplierOption[]>([])
  const [savingField, setSavingField] = useState<string | null>(null)
  const [clinicCodeByName, setClinicCodeByName] = useState<Map<string, string>>(new Map())
  // 歯式図の注文から来た行の、医院の連絡先（納品先として発注書に載せる）
  const [toothClinics, setToothClinics] = useState<{ name: string; address: string; phone: string }[]>([])
  const [manufacturerByProduct, setManufacturerByProduct] = useState<Map<string, string>>(new Map())
  const [allProducts, setAllProducts] = useState<ProductOption[]>([])
  const [productQuery, setProductQuery] = useState<Record<string, string>>({})
  const [productSuggestOpenId, setProductSuggestOpenId] = useState<string | null>(null)

  useEffect(() => { fetchData() }, [poId])

  async function fetchData(opts?: { silent?: boolean }) {
    if (!opts?.silent) setLoading(true)
    const { data: p, error: e1 } = await supabase.from("purchase_orders").select("*").eq("id", poId).single()
    if (e1 || !p) { setErr("発注書が見つかりません"); if (!opts?.silent) setLoading(false); return }
    setPo(p as PO)
    const { data: it } = await supabase.from("purchase_order_items").select("*").eq("purchase_order_id", poId)
    const itemsData = (it as Item[]) || []
    setItems(itemsData)
    loadToothClinics(itemsData).catch(() => setToothClinics([]))
    const productIds = itemsData.map(i => i.product_id).filter((id): id is string => !!id)
    if (productIds.length > 0) {
      const { data: prods } = await supabase.from("products").select("id,manufacturer").in("id", productIds)
      const map = new Map<string, string>()
      ;(prods || []).forEach((pr: any) => { if (pr.manufacturer) map.set(pr.id, pr.manufacturer) })
      setManufacturerByProduct(map)
    }
    if (p.supplier_id) {
      const { data: s } = await supabase.from("suppliers").select("*").eq("id", p.supplier_id).single()
      setSupplier(s as Supplier | null)
    } else {
      setSupplier(null)
    }
    if (allSuppliers.length === 0) {
      const { data: sups } = await supabase.from("suppliers").select("id,name").order("name").limit(1000)
      setAllSuppliers((sups as SupplierOption[]) || [])
    }
    if (clinicCodeByName.size === 0) {
      const { data: cls } = await supabase.from("clinics").select("name,clinic_code").limit(50000)
      const map = new Map<string, string>()
      ;(cls || []).forEach((c: any) => { if (c.clinic_code) map.set(c.name, c.clinic_code) })
      setClinicCodeByName(map)
    }
    if (!opts?.silent) setLoading(false)
  }

  async function changeSupplier(supplierId: string) {
    if (!po) return
    setSavingField("supplier")
    await supabase.from("purchase_orders").update({ supplier_id: supplierId || null }).eq("id", po.id)
    // 仕入先が、まだ決まっていなかった商品は、この仕入先を、次回から、標準の仕入先にする（すでに決まっている商品は、変えない）
    if (supplierId) {
      const { data: its } = await supabase.from("purchase_order_items").select("product_id").eq("purchase_order_id", po.id)
      await rememberDefaultSupplier((its || []).map(x => x.product_id as string | null), supplierId)
    }
    await fetchData({ silent: true })
    setSavingField(null)
  }

  async function updateItemField(itemId: string, patch: Partial<Item>) {
    setSavingField(itemId)
    await supabase.from("purchase_order_items").update(patch).eq("id", itemId)
    await fetchData({ silent: true })
    setSavingField(null)
  }

  async function loadToothClinics(itemsData: Item[]) {
    const oiIds = Array.from(new Set(itemsData.map(i => (i as any).source_order_item_id).filter(Boolean))) as string[]
    if (oiIds.length === 0) { setToothClinics([]); return }
    const { data: ois } = await supabase.from("order_items").select("order_id").in("id", oiIds)
    const orderIds = Array.from(new Set((ois || []).map((x: any) => x.order_id).filter(Boolean)))
    if (orderIds.length === 0) { setToothClinics([]); return }
    const { data: ords } = await supabase.from("orders").select("clinic_id,note").in("id", orderIds)
    const clinicIds = Array.from(new Set((ords || []).filter((o: any) => String(o.note || "").startsWith("歯式図から作成") && o.clinic_id).map((o: any) => o.clinic_id)))
    if (clinicIds.length === 0) { setToothClinics([]); return }
    const { data: cls } = await supabase.from("clinics").select("*").in("id", clinicIds)
    setToothClinics((cls || []).map((c: any) => ({ name: String(c.name || ""), address: [c.postal_code ? "〒" + c.postal_code : "", c.address || ""].filter(Boolean).join(" "), phone: String(c.phone || "") })))
  }

  // 明細のnote「[医院名] 注文 xxxxxxxx」の医院名部分を、印刷時だけ医院コードに置き換える
  function noteForPrint(note: string): string {
    const m = note.match(/^\[(.+?)\](.*)$/)
    if (!m) return note
    const code = clinicCodeByName.get(m[1])
    return code ? `[${code}]${m[2]}` : note
  }

  async function deleteItem(itemId: string) {
    const warn = await linkedOrderWarning({ itemId })
    if (!confirm("この明細を削除しますか？" + warn)) return
    await supabase.from("purchase_order_items").delete().eq("id", itemId)
    await fetchData({ silent: true })
  }

  async function addItem() {
    if (!po) return
    await supabase.from("purchase_order_items").insert({
      purchase_order_id: po.id,
      product_id: null,
      product_name: "",
      quantity: 1,
      unit_price: 0,
      received_quantity: 0,
    })
    await fetchData({ silent: true })
  }

  async function updateNote(note: string) {
    if (!po) return
    setSavingField("note")
    await supabase.from("purchase_orders").update({ note: note || null }).eq("id", po.id)
    setSavingField(null)
  }

  async function updateDates(patch: { ordered_at?: string; expected_at?: string }) {
    if (!po) return
    await supabase.from("purchase_orders").update(patch).eq("id", po.id)
    await fetchData({ silent: true })
  }

  // 残りを、全部まとめて入荷する（在庫に加算し、入荷数・状態・仕入納品一覧も更新する）
  async function receiveAll() {
    if (!po) return
    const c = await countPoRemaining([po.id])
    if (c.lines === 0) { alert("入荷していない商品は、ありません"); return }
    if (!confirm(`この発注書の、残り ${c.lines}行（合計 ${c.qty}個）を、すべて入荷します。在庫に加算されます。\n\nよろしいですか？`)) return
    const r = await receiveAllPoRemaining(po.id)
    if (r.errors.length) alert("一部、入荷できませんでした:\n" + r.errors.join("\n"))
    else alert(`✅ ${r.lines}行（${r.qty}個）を入荷しました`)
    await fetchData({ silent: true })
  }

  async function setStatus(status: string) {
    if (!po) return
    if (status === "取消") {
      const warn = await linkedOrderWarning({ poId: po.id })
      if (!confirm("この発注書を取消しますか？" + warn)) return
    }
    const { error } = await supabase.from("purchase_orders").update({ status }).eq("id", po.id)
    if (error) { alert("更新失敗: " + error.message); return }
    await logOp("発注書の状態を変更", { entity: "purchase_order", id: po.id, detail: { po_number: po.po_number, from: po.status, to: status } })
    fetchData({ silent: true })
  }

  async function updateReceived(itemId: string, qty: number, autoStock = true) {
    // 連打防止: 同じ行が処理中なら無視（state の古い received_quantity で diff を再計算してしまう競合防止）
    if (receivingIds.has(itemId)) return
    setReceivingIds(prev => new Set(prev).add(itemId))
    try {
      // ★ DB から最新の received_quantity を取得して diff を計算（state スナップショットだと連打で重複加算）
      const { data: latestItem } = await supabase
        .from("purchase_order_items")
        .select("product_id,received_quantity")
        .eq("id", itemId)
        .single()
      if (!latestItem) { alert("明細が見つかりません"); return }

      const beforeReceived = Number(latestItem.received_quantity || 0)
      const diff = qty - beforeReceived

      // 1) received_quantity 更新
      const { error } = await supabase.from("purchase_order_items").update({ received_quantity: qty }).eq("id", itemId)
      if (error) { alert("更新失敗: " + error.message); return }

      // 2) 在庫加算（diff のみ）
      if (autoStock && latestItem.product_id && diff !== 0) {
        const { data: prod } = await supabase.from("products").select("stock").eq("id", latestItem.product_id).single()
        if (prod) {
          const newStock = Number(prod.stock || 0) + diff
          await supabase.from("products").update({ stock: newStock }).eq("id", latestItem.product_id)
          // stock_movements 履歴
          try {
            await supabase.from("stock_movements").insert({
              product_id: latestItem.product_id,
              movement_type: diff > 0 ? "入庫" : "入庫修正",
              quantity: diff,
              before_stock: Number(prod.stock || 0),
              after_stock: newStock,
              ref_type: "purchase_order_item",
              ref_id: itemId,
              reason: `発注書 ${po?.po_number || poId.slice(0,8)} 入荷`,
            })
          } catch { /* テーブル無いとスキップ */ }
        }
      }

      // 3) 全行入荷済みなら status を 入荷済 に（最新 DB から判定）
      const { data: re } = await supabase.from("purchase_order_items").select("quantity,received_quantity").eq("purchase_order_id", poId)
      if (re) {
        const all = re.every(r => Number(r.received_quantity || 0) >= Number(r.quantity))
        const some = re.some(r => Number(r.received_quantity || 0) > 0)
        const newStatus = all ? "入荷済" : (some ? "部分入荷" : po?.status)
        if (newStatus && newStatus !== po?.status) {
          await supabase.from("purchase_orders").update({ status: newStatus }).eq("id", poId)
        }
      }

      // 4) 最後に1回だけ fetch（旧コードは2回呼んでいた）
      await fetchData({ silent: true })
    } finally {
      setReceivingIds(prev => { const n = new Set(prev); n.delete(itemId); return n })
    }
  }

  async function deletePO() {
    if (!po) return
    const warn = await linkedOrderWarning({ poId: po.id })
    if (!confirm("この発注書を完全に削除しますか？（取消の方が安全です）" + warn)) return
    await supabase.from("purchase_order_items").delete().eq("purchase_order_id", po.id)
    await deletePoLogged(po.id, "発注書の詳細")
    router.push("/admin/purchase-orders")
  }

  // メール送信: 仕入先のメールアドレス宛に発注書本文を mailto: で開く
  async function sendByEmail() {
    if (!po) return
    if (!supplier?.email) {
      alert("仕入先にメールアドレスが登録されていません。\n仕入先マスタで設定してください。")
      return
    }
    const total = items.reduce((s, i) => s + Number(i.quantity || 0) * Number(i.unit_price || 0), 0)
    const lines: string[] = []
    lines.push(`${supplier.name} 御中`)
    lines.push("")
    lines.push("いつもお世話になっております。")
    lines.push(`下記のとおり発注いたします。ご確認のほどよろしくお願いいたします。`)
    lines.push("")
    lines.push(`■ 発注書番号: ${po.po_number || po.id.slice(0, 8)}`)
    if (po.ordered_at) lines.push(`■ 発注日: ${parseDbDate(po.ordered_at).toLocaleDateString("ja-JP")}`)
    lines.push(`■ 納期希望: ${po.expected_at ? parseDbDate(po.expected_at).toLocaleDateString("ja-JP") : "最短"}`)
    lines.push("")
    lines.push("【明細】")
    items.forEach((i, idx) => {
      lines.push(`  ${idx + 1}. ${i.product_name} × ${i.quantity}`)
    })
    lines.push("")
    lines.push("※ 単価・金額は貴社見積書にてご確認ください。")
    for (const c of toothClinics) { lines.push(""); lines.push(`【納品先（歯式図の注文）】 ${c.name}`); if (c.address) lines.push(`  住所: ${c.address}`); if (c.phone) lines.push(`  TEL: ${c.phone}`) }
    if (po.note) { lines.push(""); lines.push(`備考: ${po.note}`) }
    lines.push("")
    lines.push("────────────────────")
    lines.push(COMPANY.name)
    lines.push(`〒${COMPANY.postalCode} ${COMPANY.address}`)
    lines.push(`TEL: ${COMPANY.phone}  FAX: ${COMPANY.fax}`)
    lines.push("────────────────────")
    const subject = `【発注書】${po.po_number || ""} ${COMPANY.name}より`
    const body = lines.join("\r\n")
    const mailto = `mailto:${encodeURIComponent(supplier.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
    window.location.href = mailto
    // 送信記録（あくまでメール起動の記録、実際の送信は確認できない）
    try {
      await supabase.from("email_logs").insert({
        to_email: supplier.email,
        subject,
        body,
        related_type: "purchase_order",
        related_id: po.id,
        status: "mailto_opened",
      })
      // PO に sent_method/sent_at を記録
      await supabase.from("purchase_orders").update({
        sent_method: "メール",
        sent_at: new Date().toISOString(),
      }).eq("id", po.id)
      await promoteStatusIfNeeded()
      fetchData({ silent: true })
    } catch { /* テーブル無くてもOK */ }
  }

  // 送付記録時、まだ「下書き」「未送付」のままなら「発注済」へ進める
  // （発注済・部分入荷・入荷済・取消まで進んでいるものは巻き戻さない）
  async function promoteStatusIfNeeded() {
    if (!po) return
    await supabase.from("purchase_orders")
      .update({ status: "発注済", ordered_at: po.ordered_at || new Date().toISOString() })
      .eq("id", po.id)
      .not("status", "in", "(発注済,部分入荷,入荷済,取消)")
  }

  // FAXで送付した記録（実際の送信はアプリからはできないため、手動での記録用）
  async function markSentByFax() {
    if (!po) return
    await supabase.from("purchase_orders").update({
      sent_method: "FAX",
      sent_at: new Date().toISOString(),
    }).eq("id", po.id)
    await promoteStatusIfNeeded()
    fetchData({ silent: true })
  }

  if (loading) return <p className="text-gray-400 text-center py-12">読み込み中…</p>
  if (err || !po) return <p className="text-red-600 text-center py-12">{err}</p>

  const total = items.reduce((s, i) => s + Number(i.quantity || 0) * Number(i.unit_price || 0), 0)
  const receivedTotal = items.reduce((s, i) => s + Number(i.received_quantity || 0), 0)
  const expectedTotal = items.reduce((s, i) => s + Number(i.quantity || 0), 0)

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2 no-print">
        <Link href="/admin/purchase-orders" className="text-xs text-gray-500 underline">← 一覧</Link>
        <div className="flex items-center gap-2">
          {po.status === "下書き" && <button onClick={() => setStatus("発注済")} className="text-xs px-3 py-1.5 bg-blue-600 text-white rounded">発注済にする</button>}
          {po.status === "発注済" && <button onClick={() => setStatus("部分入荷")} className="text-xs px-3 py-1.5 bg-amber-600 text-white rounded">部分入荷</button>}
          {(po.status === "発注済" || po.status === "部分入荷") && <button onClick={receiveAll} className="text-xs px-3 py-1.5 bg-emerald-600 text-white rounded font-bold" title="残りを全部まとめて入荷する（在庫に加算されます）">📦 一括入荷</button>}
          {po.status !== "取消" && po.status !== "入荷済" && <button onClick={() => setStatus("取消")} className="text-xs px-3 py-1.5 bg-gray-200 text-gray-700 rounded">取消</button>}
          <button onClick={sendByEmail} className="text-xs px-3 py-1.5 bg-blue-600 text-white rounded" title={supplier?.email ? `${supplier.email} 宛に送信` : "仕入先のメール未設定"}>✉ メール送付</button>
          <button onClick={markSentByFax}
            className={"text-xs px-3 py-1.5 rounded font-bold " + (po.sent_method === "FAX" ? "bg-emerald-100 text-emerald-700 border border-emerald-300" : "bg-white border border-gray-300 text-gray-700")}
            title="FAXで送付したら押してください（送付済みの記録用）">
            {po.sent_method === "FAX" ? "📠 FAX送信済み" : "📠 FAX送信済みにする"}
          </button>
          <button onClick={() => window.open(`/admin/purchase-orders/print?ids=${po.id}`, "_blank")} className="text-xs px-3 py-1.5 bg-gray-900 text-white rounded">🖨 印刷</button>
          <button onClick={async () => {
            const next = !editMode
            setEditMode(next)
            if (next && allProducts.length === 0) {
              const prods = await fetchAll("products", "id,name,product_code,manufacturer,cost")
              setAllProducts((prods as ProductOption[]) || [])
            }
          }} className={"text-xs px-3 py-1.5 rounded font-bold " + (editMode ? "bg-amber-600 text-white" : "bg-white border border-gray-300 text-gray-700")}>
            {editMode ? "✓ 編集を終了" : "✎ 編集する"}
          </button>
          <button onClick={deletePO} className="text-xs px-3 py-1.5 text-red-600 hover:bg-red-50 rounded">削除</button>
        </div>
      </div>

      {/* 印刷エリア */}
      <main className="bg-white rounded-lg p-8 max-w-3xl mx-auto print-area" style={{ border: "1px solid #e8eaed" }}>
        <header style={{ borderBottom: "2px solid #111", paddingBottom: 8 }}>
          <h1 style={{ fontSize: 28, letterSpacing: "0.3em", margin: "20px 0 4px", textAlign: "center" }}>発 注 書</h1>
          <p style={{ textAlign: "center", margin: 0, fontSize: 11, color: "#666" }}>No. {po.po_number || po.id.slice(0, 8)}</p>
        </header>

        <div style={{ display: "flex", gap: 20, marginTop: 24 }}>
          <div style={{ flex: 1 }}>
            {editMode ? (
              <div className="no-print" style={{ marginBottom: 6 }}>
                <label style={{ fontSize: 11, color: "#666", display: "block", marginBottom: 4 }}>仕入先</label>
                <select
                  value={po.supplier_id || ""}
                  onChange={e => changeSupplier(e.target.value)}
                  disabled={savingField === "supplier"}
                  style={{ fontSize: 15, fontWeight: 700, padding: "6px 8px", border: "1.5px solid #d1d5db", borderRadius: 6, width: "100%", maxWidth: 320 }}>
                  <option value="">（仕入先未設定）</option>
                  {allSuppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
            ) : (
              <p style={{ margin: 0, fontSize: 22, fontWeight: 700, borderBottom: "1px solid #111", paddingBottom: 6 }}>
                {supplier?.name || "(仕入先未設定)"} 御中
              </p>
            )}
            {editMode && (
              <p className="print-only" style={{ display: "none", margin: 0, fontSize: 22, fontWeight: 700, borderBottom: "1px solid #111", paddingBottom: 6 }}>
                {supplier?.name || "(仕入先未設定)"} 御中
              </p>
            )}
            {supplier?.address && <p style={{ margin: "6px 0 0", fontSize: 11, color: "#666" }}>{supplier.address}</p>}
            {supplier?.phone && <p style={{ margin: "2px 0 0", fontSize: 11, color: "#666" }}>TEL {supplier.phone}{supplier.fax && ` / FAX ${supplier.fax}`}</p>}
            {supplier?.contact && <p style={{ margin: "2px 0 0", fontSize: 11, color: "#666" }}>担当: {supplier.contact}</p>}
          </div>
          <div style={{ flexShrink: 0, fontSize: 11, lineHeight: 1.6, position: "relative", paddingRight: 70 }}>
            <p style={{ margin: 0, fontSize: 14, fontWeight: 700 }}>{COMPANY.name}</p>
            <p style={{ margin: 0 }}>〒{COMPANY.postalCode}</p>
            <p style={{ margin: 0 }}>{COMPANY.address}</p>
            <p style={{ margin: 0 }}>TEL {COMPANY.phone}</p>
            {COMPANY.fax && <p style={{ margin: 0 }}>FAX {COMPANY.fax}</p>}
            {/* 印影 */}
            <div style={{ position: "absolute", top: 0, right: 0 }}>
              <Seal size={64} />
            </div>
          </div>
        </div>

        <table style={{ width: "100%", marginTop: 18, borderCollapse: "collapse", fontSize: 12 }}>
          <tbody>
            <tr>
              <td style={td}>発注日</td><td style={td2}>{po.ordered_at ? parseDbDate(po.ordered_at).toLocaleDateString("ja-JP") : "—"}</td>
              <td style={td}>納期希望</td><td style={td2}>{po.expected_at ? parseDbDate(po.expected_at).toLocaleDateString("ja-JP") : "最短"}</td>
            </tr>
            <tr>
              <td style={td}>状態</td><td style={td2}>{po.status}</td>
              <td style={td}>送付方法</td><td style={td2}>
                {po.sent_method ? `${po.sent_method}${po.sent_at ? `（${parseDbDate(po.sent_at).toLocaleString("ja-JP", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}）` : ""}` : "— 未送付"}
              </td>
            </tr>
          </tbody>
        </table>

        {items.length === 0 && (
          <div className="no-print" style={{ marginTop: 16, padding: 16, background: "#fef3c7", border: "1px solid #fde68a", borderRadius: 8 }}>
            <p style={{ margin: 0, fontSize: 14, fontWeight: 700, color: "#92400e" }}>⚠️ この発注書には明細がありません</p>
            <p style={{ margin: "8px 0 0", fontSize: 12, color: "#78350f" }}>
              これは <strong>RLS（行レベルセキュリティ）エラー</strong> で明細作成が失敗した残骸の可能性があります。
            </p>
            <p style={{ margin: "8px 0 0", fontSize: 12, color: "#78350f" }}>
              <strong>対処:</strong>
            </p>
            <ol style={{ margin: "4px 0 8px 20px", fontSize: 12, color: "#78350f", lineHeight: 1.7 }}>
              <li>右上の「削除」ボタンでこの空発注書を削除</li>
              <li>Supabase Studio で <code style={{ background: "#fff", padding: "2px 6px", borderRadius: 3 }}>db/migrations/2026-05-05_disable_rls_again.sql</code> を実行</li>
              <li>もう一度 <a href="/admin/purchase-orders/suggest" style={{ color: "#1d4ed8", textDecoration: "underline" }}>発注書の自動提案</a> から作り直す</li>
            </ol>
            <details style={{ marginTop: 8 }}>
              <summary style={{ fontSize: 11, color: "#92400e", cursor: "pointer" }}>SQL を直接コピー（クリックで展開）</summary>
              <pre style={{ marginTop: 6, padding: 8, background: "#fff", border: "1px solid #fde68a", borderRadius: 4, fontSize: 10, overflow: "auto", maxHeight: 200 }}>{`ALTER TABLE IF EXISTS purchase_orders DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS purchase_order_items DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS stock_movements DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS stocktakes DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS stocktake_items DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS audit_logs DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS sales_reps DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS invoice_payments DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS clinic_product_prices DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS order_drafts DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS company_settings DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS notification_settings DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS email_logs DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS bank_imports DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS bank_payment_lines DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS delivery_slips DISABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS product_suppliers DISABLE ROW LEVEL SECURITY;`}</pre>
            </details>
          </div>
        )}
        {/* 価格表示トグル（社内確認用に必要なときだけ） */}
        <div className="no-print" style={{ marginTop: 12, fontSize: 11 }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer", color: "#666" }}>
            <input type="checkbox" checked={showPrices} onChange={e => setShowPrices(e.target.checked)} />
            社内管理用に価格を表示する
          </label>
          <span style={{ marginLeft: 8, fontSize: 10, color: "#999" }}>
            ※ 仕入先に価格は伝えません。印刷物・メールには出力されません。
          </span>
        </div>

        <table style={{ width: "100%", marginTop: 8, borderCollapse: "collapse", fontSize: 12 }}>
          <thead>
            <tr style={{ background: "#f3f4f6" }}>
              <th style={th}>商品名</th>
              <th style={{ ...th, textAlign: "right", width: editMode ? 70 : 60 }}>数量</th>
              {(showPrices || editMode) && (
                <>
                  <th style={{ ...th, textAlign: "right", width: 90 }} className="no-print">単価</th>
                  <th style={{ ...th, textAlign: "right", width: 90 }} className="no-print">金額</th>
                </>
              )}
              {!editMode && <th style={{ ...th, textAlign: "right", width: 80 }} className="no-print">入荷</th>}
              {editMode && <th style={{ ...th, width: 32 }} className="no-print"></th>}
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.id} style={{ borderBottom: "1px solid #eee" }}>
                <td style={tdCell}>
                  {editMode ? (
                    <>
                      <div className="no-print" style={{ position: "relative" }}>
                        <input lang="ja"
                          value={productQuery[i.id] ?? (i.product_name || "")}
                          placeholder="商品名（商品マスタから検索可）"
                          onChange={e => { setProductQuery(prev => ({ ...prev, [i.id]: e.target.value })); setProductSuggestOpenId(i.id) }}
                          onFocus={() => setProductSuggestOpenId(i.id)}
                          onBlur={e => {
                            setTimeout(() => setProductSuggestOpenId(cur => (cur === i.id ? null : cur)), 150)
                            const v = e.target.value
                            if (v !== i.product_name) updateItemField(i.id, { product_name: v })
                          }}
                          disabled={savingField === i.id}
                          className="w-full px-1.5 py-1 border border-gray-200 rounded text-xs" />
                        {productSuggestOpenId === i.id && (() => {
                          const qRaw = productQuery[i.id] ?? (i.product_name || "")
                          const q = searchKey(qRaw)
                          const q2 = romajiAlt(qRaw) ? searchKey(romajiAlt(qRaw)!) : ""
                          const matches = q
                            ? allProducts.filter(p => { const t = searchKey(`${p.name} ${p.product_code || ""} ${p.manufacturer || ""}`); return t.includes(q) || (!!q2 && t.includes(q2)) }).slice(0, 30)
                            : []
                          if (!q) return null
                          return (
                            <div style={{
                              position: "absolute", zIndex: 20, top: "100%", left: 0, right: 0,
                              background: "#fff", border: "1px solid #d1d5db", borderRadius: 6,
                              maxHeight: 240, overflowY: "auto", boxShadow: "0 4px 12px rgba(0,0,0,0.12)",
                            }}>
                              {matches.length === 0 ? (
                                <div className="px-2 py-1.5 text-[11px] text-gray-400">該当商品なし（手入力として保存されます）</div>
                              ) : (
                                matches.map(p => (
                                  <button
                                    key={p.id}
                                    type="button"
                                    onMouseDown={e => {
                                      e.preventDefault()
                                      setProductQuery(prev => ({ ...prev, [i.id]: p.name }))
                                      setProductSuggestOpenId(null)
                                      updateItemField(i.id, { product_id: p.id, product_name: p.name, unit_price: p.cost ?? i.unit_price })
                                    }}
                                    className="w-full text-left px-2 py-1.5 text-[11px] hover:bg-blue-50 border-b border-gray-50 last:border-0">
                                    <div className="text-gray-900">{p.name}</div>
                                    <div className="text-gray-400 mt-0.5">
                                      {p.product_code && <span className="mr-2">#{p.product_code}</span>}
                                      {p.manufacturer && <span>{p.manufacturer}</span>}
                                    </div>
                                  </button>
                                ))
                              )}
                            </div>
                          )
                        })()}
                      </div>
                      <span className="print-only" style={{ display: "none" }}>{i.product_name}</span>
                    </>
                  ) : i.product_name}
                  {i.product_id && manufacturerByProduct.has(i.product_id) && (
                    <span style={{ marginLeft: 6, fontSize: 10, color: "#888" }}>［{manufacturerByProduct.get(i.product_id)}］</span>
                  )}
                  {i.note && (
                    <>
                      <p className="no-print" style={{ margin: "3px 0 0", fontSize: 10, color: "#999" }}>{i.note}</p>
                      <p className="print-only" style={{ display: "none", margin: "3px 0 0", fontSize: 10, color: "#999" }}>{noteForPrint(i.note)}</p>
                    </>
                  )}
                  {!i.note && i.product_id && (
                    <p className="no-print" style={{ margin: "3px 0 0", fontSize: 10, color: "#6b7280" }} title="医院の注文に紐づかない行です（在庫の補充など）">自社在庫分（医院の注文なし）</p>
                  )}
                </td>
                <td style={{ ...tdCell, textAlign: "right" }}>
                  {editMode ? (
                    <>
                      <input type="number" defaultValue={i.quantity} min={0}
                        onBlur={e => { const v = Number(e.target.value); if (v !== i.quantity) updateItemField(i.id, { quantity: v }) }}
                        disabled={savingField === i.id}
                        className="no-print w-14 px-1 py-1 border border-gray-200 rounded text-xs text-right" />
                      <span className="print-only" style={{ display: "none" }}>{i.quantity}</span>
                    </>
                  ) : i.quantity}
                </td>
                {(showPrices || editMode) && (
                  <>
                    <td style={{ ...tdCell, textAlign: "right" }} className="no-print">
                      {editMode ? (
                        <input type="number" defaultValue={i.unit_price} min={0}
                          onBlur={e => { const v = Number(e.target.value); if (v !== i.unit_price) updateItemField(i.id, { unit_price: v }) }}
                          disabled={savingField === i.id}
                          className="w-20 px-1 py-1 border border-gray-200 rounded text-xs text-right" />
                      ) : fmtYen(i.unit_price)}
                    </td>
                    <td style={{ ...tdCell, textAlign: "right", fontWeight: 700 }} className="no-print">{fmtYen(Number(i.quantity) * Number(i.unit_price))}</td>
                  </>
                )}
                {!editMode && (
                  <td style={{ ...tdCell, textAlign: "right" }} className="no-print">
                    <input type="number" defaultValue={i.received_quantity || 0}
                      onBlur={(e) => updateReceived(i.id, Number(e.target.value))}
                      disabled={receivingIds.has(i.id)}
                      className={"w-16 px-1 py-0.5 border border-gray-200 rounded text-xs text-right " + (receivingIds.has(i.id) ? "opacity-50 bg-gray-100" : "")} />
                    {Number(i.received_quantity || 0) > 0 && (
                      <button disabled={receivingIds.has(i.id)}
                        onClick={async () => {
                          const n = Number(i.received_quantity || 0)
                          if (!confirm(`この商品の入荷 ${n}個 を取り消しますか？\n在庫が ${n} 減り、発注書の入荷数も戻ります。`)) return
                          setReceivingIds(prev => new Set(prev).add(i.id))
                          const r = await cancelPoLineReceipt(i.id, n)
                          setReceivingIds(prev => { const x = new Set(prev); x.delete(i.id); return x })
                          if (!r.ok) { alert(r.error || "取消に失敗しました"); return }
                          await fetchData({ silent: true })
                        }}
                        className="ml-1 text-[11px] px-1.5 py-0.5 rounded border border-red-200 text-red-600 hover:bg-red-50 disabled:opacity-50"
                        title="入荷を取り消す（在庫と発注書の入荷数を戻す）">取消</button>
                    )}
                  </td>
                )}
                {editMode && (
                  <td style={{ ...tdCell, textAlign: "center" }} className="no-print">
                    <button onClick={() => deleteItem(i.id)} className="text-red-500 text-sm">×</button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr style={{ background: "#f9fafb" }} className="no-print">
              <td colSpan={(showPrices || editMode) ? 3 : 2} style={{ ...tdCell, textAlign: "right", fontWeight: 700 }}>
                {(showPrices || editMode) ? "合計（社内管理用）" : "入荷進捗"}
              </td>
              {(showPrices || editMode) && (
                <td style={{ ...tdCell, textAlign: "right", fontWeight: 700, fontSize: 14 }}>{fmtYen(total)}</td>
              )}
              <td style={tdCell}>{!editMode && `${receivedTotal} / ${expectedTotal}`}</td>
            </tr>
          </tfoot>
        </table>
        {editMode && (
          <div className="no-print" style={{ marginTop: 10 }}>
            <button onClick={addItem} className="text-xs px-3 py-1.5 bg-white border border-gray-300 rounded hover:bg-gray-50">＋ 明細行を追加</button>
          </div>
        )}

        {po.change_log && (
          <div className="no-print" style={{ marginTop: 16, padding: 10, background: "#fffbeb", border: "1px solid #fcd34d", borderRadius: 4, fontSize: 12, color: "#92400e" }}>
            <div style={{ fontWeight: 700, marginBottom: 4 }}>⚠ 変更あり（注文の編集で、この発注書の行が変わりました。仕入先に連絡してください）</div>
            <div style={{ whiteSpace: "pre-wrap" }}>{po.change_log}</div>
            <button onClick={async () => { await clearPoChanged(po.id); await fetchData({ silent: true }) }} className="text-xs px-3 py-1 mt-2 bg-white border border-amber-300 rounded hover:bg-amber-50">仕入先に連絡した（印を消す）</button>
          </div>
        )}

        {toothClinics.map(c => (
          <div key={c.name} style={{ marginTop: 16, padding: 10, border: "1px solid #d1d5db", borderRadius: 4, fontSize: 12, color: "#333" }}>
            <div style={{ fontWeight: 700 }}>納品先（歯式図の注文）: {c.name}</div>
            {c.address && <div>住所: {c.address}</div>}
            {c.phone && <div>TEL: {c.phone}</div>}
          </div>
        ))}

        {po.note && (
          <div style={{ marginTop: 16, padding: 10, background: "#f9fafb", borderRadius: 4, fontSize: 11, color: "#555" }}>
            備考: {po.note}
          </div>
        )}
      </main>

      <style jsx global>{`
        @media print {
          .no-print { display: none !important; }
          .print-only { display: inline !important; }
          .mobile-bottom-nav { display: none !important; }
          nav { display: none !important; }
          .print-area { box-shadow: none !important; border: none !important; max-width: none !important; }
          .print-area tr { page-break-inside: avoid; break-inside: avoid; }
          @page { size: A4 portrait; margin: 10mm; }
        }
      `}</style>
    </div>
  )
}

const th: React.CSSProperties = { padding: "8px 8px", textAlign: "left", borderBottom: "2px solid #ddd", fontSize: 12, color: "#555" }
const td: React.CSSProperties = { padding: "4px 8px", background: "#f9fafb", fontSize: 11, color: "#555", width: 80, borderRight: "1px solid #eee" }
const td2: React.CSSProperties = { padding: "4px 8px", fontSize: 11, color: "#111", borderRight: "1px solid #eee" }
const tdCell: React.CSSProperties = { padding: "9px 8px", fontSize: 13, lineHeight: 1.6 }
