"use client"

// 注文の編集（注文管理から。数量・商品名・単価などを直せるのは、ここだけ）
// 直せる項目: 数量・単価・商品名・商品の紐づけ・行の追加と削除・備考。合計金額は自動で計算し直す。
// 納品済みの納品書は、数量・商品を変えた分だけ、在庫も増減する（「在庫管理しない」商品は、在庫を変えない）。在庫の動きに「出庫修正」で残る。
import { deletePoLogged } from "@/lib/po-delete-log"
import ClinicSelect, { type ClinicOption } from "@/app/components/ClinicSelect"
import { logOp } from "@/lib/op-log"
import { safeFrom } from "@/lib/back-to"
import { planPoDetach, describePoDetach, applyPoDetach } from "@/lib/po-detach"
import { use, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { useRouter } from "next/navigation"
import { supabase } from "@/lib/supabase"
import { fmtYen } from "@/lib/invoice"
import { forceAddOrderItemToPool } from "@/lib/po-pool"
import { releaseOrderStock, reserveOrderStock } from "@/lib/order-stock"
import { bulkUpsertClinicPrices, defaultSellPrice } from "@/lib/pricing"
import { markPoChanged, recalcPoTotal } from "@/lib/po-change-log"
type PoFixItem = { plId: string; poId: string; poNumber: string; status: string; name: string; delta: number; plQty: number; newQty: string }

type Order = { id: string; clinic_id: string; status: string; created_at: string; delivered_at: string | null; total_price: number; delivery_number: string | null; invoice_id: string | null; note: string | null }
type Item = { id: string; order_id: string; product_id: string | null; product_name: string | null; quantity: number; price: number; delivered_quantity?: number | null; stock_deducted?: number | null; note?: string | null; lot_number?: string | null }
type Line = { key: string; id: string | null; product_id: string | null; product_name: string; quantity: string; price: string; delivered: number; note: string; lot: string }
type PHit = { id: string; name: string; product_code: string | null; price: number | null; cost?: number | null; stock_managed: boolean | null }

const DELIVERED = ["納品済み", "納品済"]
// まだ受注処理をしていない状態（受注処理の画面に出る）。それ以外で足した商品は、保存のあとに、発注の判定をかける
const UNPROCESSED = ["注文受付", "確認中"]
// まだ仕入先に送っていない発注書（下書き・未送付）。ここの行は、そのまま直す／消す（「変更あり」の印は要らない）
const UNSENT = ["下書き", "未送付"]
const kata = (s: string) => s.replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60))
// 納品のときに、在庫から引いた数（入荷済み＝直送で受け取った分は、在庫を通っていない）
const deductOf = (qty: number, delivered: number) => Math.max(0, qty - Math.min(delivered, qty))

export default function DeliveryEditPage({ params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = use(params)
  const router = useRouter()
  // かんたん納品から来たときは、保存・キャンセルのあと、かんたん納品の同じ医院に戻る
  const [backTo, setBackTo] = useState("/admin/orders")
  useEffect(() => {
    const sp = new URLSearchParams(window.location.search)
    const c = sp.get("easy")
    const from = safeFrom(sp.get("from"))   // 一覧など、来た画面へ戻る
    if (c) setBackTo(`/admin/delivery-easy?clinic=${encodeURIComponent(c)}`)
    else if (from) setBackTo(from)
  }, [])
  const [order, setOrder] = useState<Order | null>(null)
  const [clinicName, setClinicName] = useState("")
  const [lines, setLines] = useState<Line[]>([])
  const [original, setOriginal] = useState<Item[]>([])
  const [note, setNote] = useState("")
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  // 受注処理が済んだ注文に商品を足したとき、保存のあとに出す「発注の確認」
  const [postAdd, setPostAdd] = useState<{ id: string; name: string; orderQty: number; stock: number | null; qty: string; delta?: number }[] | null>(null)
  const [postBusy, setPostBusy] = useState(false)
  // 個数を減らしたのに、発注書の数量が、元の注文数と違って自動では変えられなかった行。保存のあとに、発注書の数量を直すか、確認する
  const [poFix, setPoFix] = useState<{ items: PoFixItem[]; after: { id: string; name: string; orderQty: number; stock: number | null; qty: string; delta?: number }[] | null } | null>(null)
  const keySeq = useRef(0)
  const nextKey = () => "k" + (++keySeq.current)

  // 医院の変更（注文の医院を、まちがえたとき）。明細・金額・納品書番号は、そのまま。
  const [clinicEdit, setClinicEdit] = useState(false)
  const [allClinics, setAllClinics] = useState<ClinicOption[]>([])
  const [newClinicId, setNewClinicId] = useState("")
  const [clinicBusy, setClinicBusy] = useState(false)
  async function openClinicEdit() {
    if (order?.invoice_id) { alert("この納品書は、請求書に入っているため、医院を変えられません。先に、請求書から外してください。"); return }
    if (allClinics.length === 0) {
      const { data } = await supabase.from("clinics").select("id,name,corporate_name,clinic_code").order("name")
      setAllClinics((data as ClinicOption[]) || [])
    }
    setNewClinicId(""); setClinicEdit(true)
  }
  async function applyClinicChange() {
    if (!order || !newClinicId || newClinicId === order.clinic_id) return
    const to = allClinics.find(c => c.id === newClinicId)?.name || ""
    if (!confirm(`この注文の医院を変更します。

  ${clinicName}
  ↓
  ${to}

・納品書番号、商品、数量、単価は、そのままです（単価は、医院ごとの価格に自動では直りません）。
・結びついた発注書の備考の医院名も、書き換えます。

よろしいですか？`)) return
    setClinicBusy(true)
    try {
      const { error: ue } = await supabase.from("orders").update({ clinic_id: newClinicId }).eq("id", order.id)
      if (ue) { alert("医院を変更できませんでした: " + ue.message); return }
      // 発注書の行の備考「[旧医院名] 注文 xxxxxxxx 明細yyyyyyyy」の医院名を、新しい医院名に書き換える
      const oldTag = "[" + clinicName + "] 注文 " + order.id.slice(0, 8)
      const { data: pls } = await supabase.from("purchase_order_items").select("id,note").ilike("note", "%注文 " + order.id.slice(0, 8) + "%")
      let n = 0
      for (const pl of pls || []) {
        if (!String(pl.note || "").startsWith(oldTag)) continue
        await supabase.from("purchase_order_items").update({ note: String(pl.note).replace(oldTag, "[" + to + "] 注文 " + order.id.slice(0, 8)) }).eq("id", pl.id)
        n++
      }
      await logOp("注文の医院を変更", { entity: "order", id: order.id, detail: { from: clinicName, to, po_lines: n } })
      setOrder({ ...order, clinic_id: newClinicId }); setClinicName(to); setClinicEdit(false)
      alert(`医院を「${to}」に変更しました。発注書の行 ${n}件 の備考も書き換えました。`)
    } finally { setClinicBusy(false) }
  }

  // 商品の検索（行ごと）
  // この医院の「価格の決め方」と、記憶された価格（商品を選んだとき、販売価格を自動で入れる）
  const [priceRule, setPriceRule] = useState<{ price_mode: string | null; price_rate: number | null } | null>(null)
  const [rememberedPrices, setRememberedPrices] = useState<Map<string, number>>(new Map())
  const [pickKey, setPickKey] = useState<string | null>(null)
  const [pickQ, setPickQ] = useState("")
  const [hits, setHits] = useState<PHit[]>([])
  const seq = useRef(0)

  useEffect(() => { (async () => {
    const { data: o } = await supabase.from("orders").select("*").eq("id", orderId).single()
    if (!o) { setLoading(false); return }
    setOrder(o as Order); setNote((o as Order).note || "")
    const { data: i } = await supabase.from("order_items").select("*").eq("order_id", orderId).order("sort_no", { ascending: true, nullsFirst: false }).order("id")
    const its = (i as Item[]) || []
    setOriginal(its)
    setLines(its.map(it => ({ key: nextKey(), id: it.id, product_id: it.product_id, product_name: it.product_name || "", quantity: String(it.quantity ?? ""), price: String(it.price ?? ""), delivered: Number(it.delivered_quantity || 0), note: it.note || "", lot: it.lot_number || "" })))
    if ((o as Order).clinic_id) {
      let { data: c, error: ce } = await supabase.from("clinics").select("name,price_mode,price_rate").eq("id", (o as Order).clinic_id).single()
      if (ce) c = (await supabase.from("clinics").select("name").eq("id", (o as Order).clinic_id).single()).data as typeof c   // 価格の決め方の欄が、まだ無いデータベースでも、医院名を読めるように
      setClinicName((c as { name?: string } | null)?.name || "")
      setPriceRule({ price_mode: (c as { price_mode?: string | null } | null)?.price_mode ?? null, price_rate: (c as { price_rate?: number | null } | null)?.price_rate ?? null })
      const { data: cps } = await supabase.from("clinic_prices").select("product_id,unit_price").eq("clinic_id", (o as Order).clinic_id)
      setRememberedPrices(new Map(((cps as { product_id: string; unit_price: number }[]) || []).map(x => [x.product_id, Number(x.unit_price)])))
    }
    setLoading(false)
  })() }, [orderId])

  useEffect(() => {
    if (!pickKey) return
    const q = pickQ.normalize("NFKC").toLowerCase().trim()
    if (!q) { setHits([]); return }
    const my = ++seq.current
    const t = setTimeout(async () => {
      let qb = supabase.from("products").select("id,name,product_code,price,cost,stock_managed")
      for (const tk of q.split(/\s+/).filter(Boolean).map(x => x.replace(/[%_]/g, "_"))) qb = qb.ilike("search_key", `%${kata(tk)}%`)
      const r = await qb.order("name").limit(8)
      if (my === seq.current) setHits((r.data as PHit[]) || [])
    }, 200)
    return () => clearTimeout(t)
  }, [pickQ, pickKey])

  const total = useMemo(() => lines.reduce((s, l) => s + (Number(l.price) || 0) * (Number(l.quantity) || 0), 0), [lines])
  const update = (key: string, patch: Partial<Line>) => setLines(prev => prev.map(l => l.key === key ? { ...l, ...patch } : l))
  const isDelivered = !!order && DELIVERED.includes(order.status)

  function pickProduct(key: string, p: PHit) {
    const cur = lines.find(l => l.key === key)
    update(key, {
      product_id: p.id,
      // 「在庫管理しない」商品は、行の商品名を残す。ふつうの商品は、商品名を商品マスタの名前に合わせる
      product_name: p.stock_managed === false && cur?.product_name ? cur.product_name : p.name,
      price: cur && Number(cur.price) > 0 ? cur.price : String(defaultSellPrice(priceRule, p, rememberedPrices.get(p.id))),
    })
    setPickKey(null); setPickQ(""); setHits([])
  }

  // 明細が1行もなくなったとき、注文ごと削除する（注文管理の「削除」と同じ処理）
  async function deleteWholeOrder() {
    if (!order) return
    if (order.invoice_id) { setError("この納品書は、請求書に入っているため、削除できません。先に、請求書から外してください。"); return }
    const isDel = ["納品済み", "納品済"].includes(order.status)
    const poPlan = await planPoDetach(original.map(x => x.id))
    const msg = (isDel ? "⚠️ 「納品済み」の注文です。業務記録（納品実績）が失われます。\n\n" : "") +
      `明細が1行もありません。\n注文 ${order.delivery_number || order.id.slice(0, 8)}（${clinicName}）を、注文ごと削除します。\n元に戻せません。よろしいですか？`
    if (!confirm(msg + describePoDetach(poPlan))) return
    setSaving(true)
    try {
      if (!isDel) await releaseOrderStock(order.id, "注文を削除（編集画面）")
      await supabase.from("order_items").delete().eq("order_id", order.id)
      const { error: de } = await supabase.from("orders").delete().eq("id", order.id)
      if (de) { setError("削除に失敗しました: " + de.message); return }
      await logOp("注文を削除（編集画面で明細が0行）", { entity: "order", id: order.id, detail: { delivery_number: order.delivery_number, clinic: clinicName, before: original.map(o => ({ name: o.product_name, qty: o.quantity })) } })
      const poNotes = await applyPoDetach(poPlan, "注文の削除")
      if (poNotes.length) alert("注文を削除しました。\n発注書について、確認してください:\n" + poNotes.join("\n"))
      router.push(backTo)
    } finally { setSaving(false) }
  }

  async function save() {
    if (!order) return
    setError("")
    const clean = lines.filter(l => l.product_name.trim() || l.product_id)
    for (const l of clean) {
      const q = Number(l.quantity), p = Number(l.price)
      if (!Number.isFinite(q) || q <= 0) { setError(`「${l.product_name || "商品名なし"}」の数量は、1以上の数字にしてください`); return }
      if (!Number.isFinite(p) || p < 0) { setError(`「${l.product_name || "商品名なし"}」の単価は、0以上の数字にしてください`); return }
    }
    if (clean.length === 0) { await deleteWholeOrder(); return }
    if (order.invoice_id && !confirm("この納品書は、請求書に入っています。\n金額を変えても、発行済みの請求書は、自動では変わりません（請求書を取り消して、作り直してください）。\n保存しますか？")) return

    setSaving(true)
    try {
      // 在庫の増減（納品済みのときだけ）: 商品ごとに「元の引いた数 − 新しい引く数」を戻す
      const net = new Map<string, number>()
      if (isDelivered) {
        original.forEach(o => { if (o.product_id) net.set(o.product_id, (net.get(o.product_id) || 0) + deductOf(Number(o.quantity), Number(o.delivered_quantity || 0))) })
        clean.forEach(l => { if (l.product_id) net.set(l.product_id, (net.get(l.product_id) || 0) - deductOf(Number(l.quantity), l.id ? l.delivered : 0)) })
      }
      const changed = Array.from(net).filter(([, v]) => v !== 0)
      const stockPlan: { id: string; name: string; before: number; after: number; delta: number }[] = []
      if (changed.length) {
        const { data: ps } = await supabase.from("products").select("id,name,stock,stock_managed").in("id", changed.map(([id]) => id))
        for (const [pid, delta] of changed) {
          const p = (ps || []).find(x => x.id === pid)
          if (!p || p.stock_managed === false) continue
          stockPlan.push({ id: pid, name: p.name, before: Number(p.stock || 0), after: Number(p.stock || 0) + delta, delta })
        }
        const neg = stockPlan.filter(x => x.after < 0)
        if (neg.length && !confirm(`在庫がマイナスになる商品があります:\n${neg.map(x => `・${x.name}（${x.before} → ${x.after}）`).join("\n")}\n続けますか？`)) { setSaving(false); return }
      }

      // 明細: 更新・追加・削除
      const keptIds = new Set(clean.filter(l => l.id).map(l => l.id as string))
      const addedIds: string[] = []
      const addedInfo: { id: string; product_id: string | null; name: string; qty: number }[] = []
      const removed = original.filter(o => !keptIds.has(o.id)).map(o => o.id)

      // 削除する行に結びついた発注書の行を調べる。
      // 下書き（発注プール）の行は、いっしょに消す。送信済み（発注済・部分入荷）で、入荷前の行も消して、発注書に「変更あり」の印を付ける。入荷が始まっている行は、変えずに知らせる
      const removedPoLines: { id: string; poId: string; name: string; received: boolean }[] = []
      for (const rid of removed) {
        const { data: pls } = await supabase.from("purchase_order_items").select("id,purchase_order_id,product_name,received_quantity").ilike("note", `%明細${rid.slice(0, 8)}%`)
        for (const pl of pls || []) removedPoLines.push({ id: pl.id, poId: pl.purchase_order_id, name: pl.product_name || "商品", received: Number(pl.received_quantity || 0) > 0 })
      }
      const poHeadById = new Map<string, { status: string; po_number: string }>()
      const loadHeads = async (ids: string[]) => {
        const need = ids.filter(id => !poHeadById.has(id))
        if (!need.length) return
        const { data: hs } = await supabase.from("purchase_orders").select("id,status,po_number").in("id", need)
        for (const h of hs || []) poHeadById.set(h.id, { status: h.status, po_number: h.po_number })
      }
      await loadHeads(Array.from(new Set(removedPoLines.map(x => x.poId))))
      const SENT = ["発注済", "部分入荷"]
      const draftLines = removedPoLines.filter(x => UNSENT.includes(poHeadById.get(x.poId)?.status || "") && !x.received)
      const sentRemovable = removedPoLines.filter(x => SENT.includes(poHeadById.get(x.poId)?.status || "") && !x.received)
      const keptPoLines = removedPoLines.filter(x => !draftLines.includes(x) && !sentRemovable.includes(x) && poHeadById.get(x.poId)?.status !== "取消")
      if (draftLines.length || sentRemovable.length || keptPoLines.length) {
        const m = ["削除する商品に、発注書の行が結びついています。"]
        if (draftLines.length) m.push(`・まだ送っていない発注書（下書き・未送付）の ${draftLines.length}行 は、いっしょに消します`)
        if (sentRemovable.length) m.push(`・送信済みの発注書の ${sentRemovable.length}行 も消して、その発注書に「変更あり」の印を付けます（仕入先への連絡が必要です）`)
        if (keptPoLines.length) m.push(`・入荷が始まっている／発注書が入荷済み・取消などの ${keptPoLines.length}行 は、変えません（保存のあとに、お知らせします）`)
        if (!confirm(m.join("\n") + "\n\n保存しますか？")) { setSaving(false); return }
      }
      // 受注処理で在庫から引いてあった行のうち、数量・商品を変えた行と、消す行は、いったん在庫を戻す（保存のあとで、引き直す）
      if (!isDelivered) {
        const touchedIds = original.filter(o => {
          if (removed.includes(o.id)) return true
          const l = clean.find(x => x.id === o.id)
          return !!l && (Number(l.quantity) !== Number(o.quantity) || (l.product_id || null) !== (o.product_id || null))
        }).map(o => o.id)
        if (touchedIds.length) {
          const rr = await releaseOrderStock(orderId, "注文の編集（数量・商品の変更）", touchedIds)
          if (rr.errors.length) throw new Error("在庫を戻せませんでした。保存を中止します: " + rr.errors.join(" / "))
        }
      }
      for (const l of clean) {
        const row = { product_id: l.product_id, product_name: l.product_name.trim() || null, quantity: Number(l.quantity), price: Number(l.price), note: l.note.trim() || null, lot_number: l.lot.trim() || null }
        if (l.id) { const { error: e } = await supabase.from("order_items").update(row).eq("id", l.id); if (e) throw new Error("明細の更新に失敗: " + e.message) }
        else { const { data: ins, error: e } = await supabase.from("order_items").insert({ ...row, order_id: orderId }).select("id").single(); if (e) throw new Error("明細の追加に失敗: " + e.message); if (ins) { addedIds.push(ins.id as string); addedInfo.push({ id: ins.id as string, product_id: l.product_id, name: l.product_name.trim() || "商品", qty: Number(l.quantity) }) } }
      }
      if (removed.length) { const { error: e } = await supabase.from("order_items").delete().in("id", removed); if (e) throw new Error("明細の削除に失敗: " + e.message) }

      // 発注書の行にも反映する。備考の「明細xxxxxxxx」で結ぶ（入荷前の行だけ）。
      // 下書き: 商品名・商品を合わせる。数量は、元の注文数と同じだったときだけ合わせる。
      // 送信済み（発注済・部分入荷）: 同じように変えて、発注書に「変更あり」と、変えた内容を残す。
      const poNotes: string[] = []
      const fixCands: PoFixItem[] = []   // 個数を減らしたが、発注書の数量が合わず、自動では変えなかった行
      const changeTexts = new Map<string, string[]>()   // 発注書ID → 変えた内容
      const touchedPo = new Set<string>()               // 合計を計算し直す発注書
      const absorbed = new Set<string>()                // 発注書の数量も、増やした数に合わせた明細（追加の発注は、要らない）
      const addChange = (poId: string, text: string) => { changeTexts.set(poId, [...(changeTexts.get(poId) || []), text]) }

      // 削除した行
      for (const x of draftLines) { await supabase.from("purchase_order_items").delete().eq("id", x.id); touchedPo.add(x.poId) }
      for (const x of sentRemovable) {
        await supabase.from("purchase_order_items").delete().eq("id", x.id)
        touchedPo.add(x.poId)
        addChange(x.poId, "「" + x.name + "」を削除（注文の編集）")
      }
      for (const x of keptPoLines) {
        const h = poHeadById.get(x.poId)
        poNotes.push("・" + x.name + "（発注書 " + (h?.po_number || "") + "・" + (h?.status || "") + "）… " + (x.received ? "入荷が始まっているので" : "発注書の状態のため") + "、発注書の行は消していません")
      }

      // 変えた行
      for (const l of clean) {
        if (!l.id) continue
        const o0 = original.find(o => o.id === l.id)
        if (!o0) continue
        const newName = l.product_name.trim()
        const nameChanged = (o0.product_name || "") !== newName || (o0.product_id || null) !== (l.product_id || null)
        const qtyChanged = Number(o0.quantity) !== Number(l.quantity)
        if (!nameChanged && !qtyChanged) continue
        const { data: pls } = await supabase.from("purchase_order_items").select("id,purchase_order_id,product_name,quantity,received_quantity").ilike("note", `%明細${l.id.slice(0, 8)}%`)
        await loadHeads(Array.from(new Set((pls || []).map(p => p.purchase_order_id))))
        for (const pl of pls || []) {
          if (Number(pl.received_quantity || 0) > 0) continue
          const h = poHeadById.get(pl.purchase_order_id)
          const isDraftPo = UNSENT.includes(h?.status || "")
          const isSentPo = SENT.includes(h?.status || "")
          if (!isDraftPo && !isSentPo) continue
          const patchRow: Record<string, unknown> = {}
          const texts: string[] = []
          if (nameChanged) { patchRow.product_name = newName || null; patchRow.product_id = l.product_id; texts.push("商品名「" + (pl.product_name || o0.product_name || "") + "」→「" + newName + "」") }
          if (qtyChanged) {
            if (Number(pl.quantity) === Number(o0.quantity)) { patchRow.quantity = Number(l.quantity); texts.push("「" + (newName || "商品") + "」の数量 " + pl.quantity + " → " + l.quantity) }
            else if (Number(l.quantity) < Number(o0.quantity)) fixCands.push({ plId: pl.id, poId: pl.purchase_order_id, poNumber: h?.po_number || "", status: h?.status || "", name: newName || "商品", delta: Number(o0.quantity) - Number(l.quantity), plQty: Number(pl.quantity), newQty: String(Math.max(0, Number(pl.quantity) - (Number(o0.quantity) - Number(l.quantity)))) })
            else poNotes.push("・" + (newName || "商品") + "（発注書 " + (h?.po_number || "") + "）… 発注書の数量が注文の数量と違うため、数量は自動では変えていません")
          }
          if (Object.keys(patchRow).length === 0) continue
          await supabase.from("purchase_order_items").update(patchRow).eq("id", pl.id)
          if (patchRow.quantity !== undefined) { touchedPo.add(pl.purchase_order_id); absorbed.add(l.id) }
          if (isSentPo) for (const t of texts) addChange(pl.purchase_order_id, t)
        }
      }

      // 個数を増やした行のうち、発注書の数量が、いっしょに増えなかったもの（発注書に入っていない、数量が違う、入荷が始まっている）。増えた分の発注を、あとで確認する
      const increasedInfo: { id: string; product_id: string | null; name: string; qty: number; delta: number }[] = []
      for (const l of clean) {
        if (!l.id || absorbed.has(l.id)) continue
        const o0 = original.find(o => o.id === l.id)
        if (!o0 || !(Number(l.quantity) > Number(o0.quantity))) continue
        increasedInfo.push({ id: l.id, product_id: l.product_id, name: l.product_name.trim() || "商品", qty: Number(l.quantity), delta: Number(l.quantity) - Number(o0.quantity) })
      }

      // 発注書の合計を直す（行が無くなった下書きは、発注書ごと消す）。送信済みの発注書には「変更あり」を残す
      for (const poId of Array.from(touchedPo)) {
        const { count } = await supabase.from("purchase_order_items").select("id", { count: "exact", head: true }).eq("purchase_order_id", poId)
        if ((count || 0) === 0 && UNSENT.includes(poHeadById.get(poId)?.status || "")) await deletePoLogged(poId, "注文の編集")
        else await recalcPoTotal(poId)
      }
      for (const [poId, texts] of Array.from(changeTexts)) {
        await markPoChanged(poId, texts)
        const h = poHeadById.get(poId)
        poNotes.push("・発注書 " + (h?.po_number || "") + " に「変更あり」の印を付けました。仕入先へ連絡してください")
      }

      // 合計金額・備考
      const { error: oe } = await supabase.from("orders").update({ total_price: total, note: note.trim() || null }).eq("id", orderId)
      if (oe) throw new Error("合計金額の更新に失敗: " + oe.message)

      // 在庫
      for (const s of stockPlan) {
        const { error: se } = await supabase.from("products").update({ stock: s.after }).eq("id", s.id)
        if (se) { alert(`在庫の更新に失敗しました（${s.name}）: ${se.message}`); continue }
        try {
          await supabase.from("stock_movements").insert({
            product_id: s.id, movement_type: "出庫修正", quantity: s.delta, before_stock: s.before, after_stock: s.after,
            ref_type: "order", ref_id: orderId, reason: `納品書の編集 ${order.delivery_number || ""}`.trim(),
          })
        } catch { /* 記録のみ */ }
      }
      // 単価を変えた行（追加した行を含む）は、この医院の、この商品の価格として、次回から使えるように記憶する
      await bulkUpsertClinicPrices(order.clinic_id, clean.filter(l => {
        const o0 = l.id ? original.find(o => o.id === l.id) : null
        return !o0 || Number(o0.price) !== Number(l.price)
      }).map(l => ({ product_id: l.product_id, price: Number(l.price) })))
      // 準備中の注文は、足りる行を、在庫から引き直す（足りない行は、引かない）
      if (!isDelivered && !UNPROCESSED.includes(order.status)) {
        const rv = await reserveOrderStock(orderId, "注文の編集（在庫を確保）")
        if (rv.errors.length) alert("在庫の確保で問題がありました。在庫を確認してください: " + rv.errors.join(" / "))
      }
      await logOp("注文を編集", { entity: "order", id: orderId, detail: { delivery_number: order.delivery_number, lines: clean.length, before: original.map(o => ({ name: o.product_name, qty: o.quantity })), after: clean.map(c => ({ name: c.product_name, qty: Number(c.quantity) })) } })
      // 受注処理が済んでいる注文（準備中など）に足した商品は、受注処理の画面に出ない。保存のあとに、発注する数を選ぶ画面を出す（在庫があっても、発注できる）
      if ((addedInfo.length > 0 || increasedInfo.length > 0) && !isDelivered && !UNPROCESSED.includes(order.status)) {
        const pids = Array.from(new Set([...addedInfo, ...increasedInfo].map(x => x.product_id).filter(Boolean) as string[]))
        const stockById = new Map<string, { stock: number; managed: boolean }>()
        if (pids.length) {
          const { data: ps } = await supabase.from("products").select("id,stock,stock_managed").in("id", pids)
          for (const p of ps || []) stockById.set(p.id, { stock: Number(p.stock || 0), managed: p.stock_managed !== false })
        }
        const list = [
          ...addedInfo.map(x => {
            const st = x.product_id ? stockById.get(x.product_id) : undefined
            const stock = st && st.managed ? st.stock : null
            const short = stock == null ? x.qty : Math.max(0, x.qty - Math.max(0, stock))
            return { id: x.id, name: x.name, orderQty: x.qty, stock, qty: String(short) } as { id: string; name: string; orderQty: number; stock: number | null; qty: string; delta?: number }
          }),
          // 個数を増やした行: 増えた分だけを、発注の対象にする（初めの数は、足りない分と、増えた分の、小さいほう）
          ...increasedInfo.map(x => {
            const st = x.product_id ? stockById.get(x.product_id) : undefined
            const stock = st && st.managed ? st.stock : null
            const short = stock == null ? x.delta : Math.max(0, x.qty - Math.max(0, stock))
            return { id: x.id, name: x.name, orderQty: x.qty, stock, qty: String(Math.min(x.delta, short)), delta: x.delta } as { id: string; name: string; orderQty: number; stock: number | null; qty: string; delta?: number }
          }),
        ]
        if (poNotes.length) alert("注文を保存しました。\n発注書について、確認してください:\n" + poNotes.join("\n"))
        if (fixCands.length) { setPoFix({ items: fixCands, after: list }); setSaving(false); return }
        setPostAdd(list)
        setSaving(false)
        return
      }
      if (fixCands.length) {
        if (poNotes.length) alert("注文を保存しました。\n発注書について、確認してください:\n" + poNotes.join("\n"))
        setPoFix({ items: fixCands, after: null })
        setSaving(false)
        return
      }
      if (poNotes.length) alert("注文を保存しました。\n発注書について、確認してください:\n" + poNotes.join("\n"))
      router.push(backTo)
    } catch (e) {
      setError((e as Error).message)
      setSaving(false)
    }
  }

  async function submitPoFix() {
    if (!poFix) return
    setPostBusy(true)
    try {
      const changes = new Map<string, string[]>()
      const touched = new Set<string>()
      const heads = new Map<string, { status: string; poNumber: string }>()
      for (const it of poFix.items) {
        const nq = Number(it.newQty)
        if (!Number.isFinite(nq) || nq < 0 || nq === it.plQty) continue
        // 入荷が始まった行は、入荷数より少なくしない（途中で入荷が入っていた場合の保険）
        const { data: cur } = await supabase.from("purchase_order_items").select("received_quantity").eq("id", it.plId).single()
        if (nq < Number(cur?.received_quantity || 0)) { alert("「" + it.name + "」は、すでに " + cur?.received_quantity + " 入荷しているため、それより少なくはできません"); continue }
        if (nq === 0) await supabase.from("purchase_order_items").delete().eq("id", it.plId)
        else await supabase.from("purchase_order_items").update({ quantity: nq }).eq("id", it.plId)
        touched.add(it.poId)
        heads.set(it.poId, { status: it.status, poNumber: it.poNumber })
        if (!UNSENT.includes(it.status)) changes.set(it.poId, [...(changes.get(it.poId) || []), "「" + it.name + "」の数量 " + it.plQty + " → " + nq + (nq === 0 ? "（行を削除）" : "") + "（注文の個数を減らしたため）"])
      }
      for (const poId of Array.from(touched)) {
        const { count } = await supabase.from("purchase_order_items").select("id", { count: "exact", head: true }).eq("purchase_order_id", poId)
        if ((count || 0) === 0 && UNSENT.includes(heads.get(poId)?.status || "")) await deletePoLogged(poId, "注文の編集")
        else await recalcPoTotal(poId)
      }
      for (const [poId, texts] of Array.from(changes)) await markPoChanged(poId, texts)
      const sentNums = Array.from(changes.keys()).map(id => heads.get(id)?.poNumber).filter(Boolean)
      if (sentNums.length) alert("発注書 " + sentNums.join("、") + " に「変更あり」の印を付けました。仕入先へ連絡してください。")
    } finally {
      setPostBusy(false)
    }
    const after = poFix.after
    setPoFix(null)
    if (after) setPostAdd(after)
    else router.push(backTo)
  }

  async function submitPostAdd() {
    if (!postAdd) return
    setPostBusy(true)
    const errs: string[] = []
    for (const r of postAdd) {
      const q = Number(r.qty)
      if (!(q > 0)) continue
      const res = await forceAddOrderItemToPool(r.id, undefined, q, { allowDuplicate: !!r.delta })
      if (!res.ok) errs.push("・" + r.name + ": " + res.error)
    }
    setPostBusy(false)
    if (errs.length) { alert("入れられなかった商品があります:\n" + errs.join("\n")); return }
    router.push(backTo)
  }

  if (loading) return <p className="text-gray-400 text-center py-12">読み込み中…</p>
  if (!order) return <p className="text-red-600 text-center py-12">注文が見つかりません</p>

  return (
    <div className="max-w-5xl mx-auto space-y-3">
      <div className="flex items-center flex-wrap gap-2">
        <Link href={backTo} className="px-3 py-1.5 border border-gray-200 rounded text-sm bg-white hover:bg-gray-50">{backTo === "/admin/orders" ? "← 注文管理" : "← かんたん納品"}</Link>
        <h1 className="font-bold text-gray-900" style={{ fontSize: 20 }}>注文の編集</h1>
        <span className="text-sm text-gray-500 font-mono">{order.delivery_number}</span>
        <span className="text-sm text-gray-700">{clinicName}</span>
        <button onClick={openClinicEdit} className="text-[11px] px-2 py-0.5 rounded border border-gray-300 bg-white text-gray-600 hover:bg-gray-50" title="医院をまちがえたとき">医院を変更</button>
        <span className="text-xs px-2 py-0.5 rounded bg-gray-100 text-gray-600">{order.status}</span>
      </div>

      {clinicEdit && (
        <div className="bg-amber-50 border border-amber-200 rounded px-3 py-2 flex items-center gap-2 flex-wrap">
          <span className="text-sm text-amber-900">変更先の医院:</span>
          <ClinicSelect clinics={allClinics} value={newClinicId} onChange={setNewClinicId} />
          <button onClick={applyClinicChange} disabled={!newClinicId || clinicBusy} className="px-3 py-1 text-sm rounded bg-amber-600 text-white disabled:opacity-40">{clinicBusy ? "変更中…" : "この医院に変更"}</button>
          <button onClick={() => setClinicEdit(false)} className="px-3 py-1 text-sm rounded border border-gray-300 bg-white">やめる</button>
        </div>
      )}

      {isDelivered && (
        <div className="text-xs bg-sky-50 border border-sky-200 text-sky-800 rounded px-3 py-2">
          納品済みの納品書です。数量や商品を変えると、変えた分だけ在庫も増減します（「在庫管理しない」商品は、在庫を変えません）。
        </div>
      )}
      {error && <div className="text-sm bg-red-50 border border-red-200 text-red-700 rounded px-3 py-2">{error}</div>}

      <div className="bg-white rounded-lg border border-gray-200 overflow-visible">
        <table className="w-full text-[13px]" style={{ borderCollapse: "collapse" }}>
          <thead className="bg-gray-50">
            <tr className="text-[12px] text-gray-600 border-b border-gray-200">
              <th className="px-2 py-2 text-left">商品名（納品書に印字）</th>
              <th className="px-2 py-2 text-left w-56">商品の紐づけ</th>
              <th className="px-2 py-2 text-right w-20">数量</th>
              <th className="px-2 py-2 text-right w-28">単価</th>
              <th className="px-2 py-2 text-right w-28">小計</th>
              <th className="px-2 py-2 w-12"></th>
            </tr>
          </thead>
          <tbody>
            {lines.map(l => (
              <tr key={l.key} className="border-b border-gray-100 align-top">
                <td className="px-2 py-1.5">
                  <input lang="ja" value={l.product_name} onChange={e => update(l.key, { product_name: e.target.value })} className="w-full px-2 py-1 border border-gray-200 rounded" placeholder="商品名" />
                  <div className="flex gap-1 mt-1">
                    <input value={l.lot} onChange={e => update(l.key, { lot: e.target.value })} className="w-28 px-2 py-0.5 border border-dashed border-gray-200 rounded text-xs bg-gray-50" placeholder="LOT番号" />
                    <input lang="ja" value={l.note} onChange={e => update(l.key, { note: e.target.value })} className="flex-1 px-2 py-0.5 border border-dashed border-gray-200 rounded text-xs bg-gray-50" placeholder="この商品の備考" />
                  </div>
                </td>
                <td className="px-2 py-1.5 relative">
                  <div className="flex items-center gap-1">
                    <span className={"text-[12px] flex-1 " + (l.product_id ? "text-emerald-700" : "text-gray-400")}>{l.product_id ? "✓ 商品マスタに紐づいています" : "未紐づき（手入力）"}</span>
                    <button onClick={() => { setPickKey(pickKey === l.key ? null : l.key); setPickQ(""); setHits([]) }} className="text-[11px] px-2 py-0.5 rounded border border-gray-300 hover:bg-gray-50">{pickKey === l.key ? "閉じる" : "商品を選ぶ"}</button>
                    {l.product_id && <button onClick={() => update(l.key, { product_id: null })} className="text-[11px] px-1.5 py-0.5 rounded border border-gray-200 text-gray-500 hover:bg-gray-50" title="紐づけを外す">外す</button>}
                  </div>
                  {pickKey === l.key && (
                    <div className="absolute z-20 left-2 right-2 mt-1 bg-white border border-gray-300 rounded shadow-lg p-2">
                      <input lang="ja" autoFocus value={pickQ} onChange={e => setPickQ(e.target.value)} placeholder="商品名・コードで検索" className="w-full px-2 py-1 border border-gray-200 rounded text-[13px]" />
                      <div className="max-h-52 overflow-auto mt-1">
                        {hits.map(p => (
                          <button key={p.id} onClick={() => pickProduct(l.key, p)} className="block w-full text-left px-2 py-1 text-[12px] hover:bg-blue-50 border-b border-gray-100">
                            {p.name}<span className="text-gray-400 ml-1">{p.product_code || ""}</span>{p.stock_managed === false && <span className="ml-1 text-sky-600">在庫管理なし</span>}
                          </button>
                        ))}
                        {pickQ.trim() && hits.length === 0 && <p className="text-[12px] text-gray-400 px-2 py-1">該当なし</p>}
                      </div>
                    </div>
                  )}
                </td>
                <td className="px-2 py-1.5"><input type="number" min={1} value={l.quantity} onChange={e => update(l.key, { quantity: e.target.value })} className="w-full px-2 py-1 border border-gray-200 rounded text-right" /></td>
                <td className="px-2 py-1.5"><input type="number" min={0} step="any" value={l.price} onChange={e => update(l.key, { price: e.target.value })} className="w-full px-2 py-1 border border-gray-200 rounded text-right" /></td>
                <td className="px-2 py-1.5 text-right tabular-nums font-bold pt-2.5">{fmtYen((Number(l.price) || 0) * (Number(l.quantity) || 0))}</td>
                <td className="px-2 py-1.5 text-center pt-2">
                  <button onClick={() => { if (confirm(`「${l.product_name || "この行"}」を削除しますか？`)) setLines(prev => prev.filter(x => x.key !== l.key)) }} className="text-red-500 text-lg leading-none" title="この行を削除">×</button>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td className="px-2 py-2"><button onClick={() => setLines(prev => [...prev, { key: nextKey(), id: null, product_id: null, product_name: "", quantity: "1", price: "0", delivered: 0, note: "", lot: "" }])} className="text-[12px] px-3 py-1 rounded border border-gray-300 hover:bg-gray-50">＋ 行を追加</button></td>
              <td></td><td></td>
              <td className="px-2 py-2 text-right text-[12px] text-gray-600">合計（税抜）</td>
              <td className="px-2 py-2 text-right font-bold text-base tabular-nums">{fmtYen(total)}</td>
              <td></td>
            </tr>
          </tfoot>
        </table>
      </div>

      <div className="bg-white rounded-lg border border-gray-200 p-3">
        <label className="block text-[12px] font-bold text-gray-600 mb-1">備考</label>
        <textarea lang="ja" value={note} onChange={e => setNote(e.target.value)} rows={2} className="w-full px-2 py-1.5 border border-gray-200 rounded text-sm" />
      </div>

      <div className="flex justify-end gap-2 sticky bottom-2">
        <Link href={backTo} className="px-4 py-2 text-sm text-gray-600 bg-white border border-gray-200 rounded hover:bg-gray-50">キャンセル</Link>
        <button onClick={save} disabled={saving} className="px-5 py-2 text-sm font-bold bg-blue-600 text-white rounded hover:bg-blue-700 disabled:bg-gray-300">{saving ? "保存中…" : "✓ 保存"}</button>
      </div>

      {poFix && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: "rgba(0,0,0,0.4)" }}>
          <div className="bg-white rounded-lg shadow-xl w-full max-w-xl p-4 space-y-3">
            <div className="font-bold text-gray-900">発注書の数量も、減らしますか？</div>
            <p className="text-xs text-gray-600">個数を減らしましたが、次の発注書の行は、数量が注文の数量と違うため、自動では変えていません。減らす場合は、新しい数量を入れてください（0 にすると、その行を消します）。送信済みの発注書は、「変更あり」の印が付くので、仕入先へ連絡してください。</p>
            <table className="w-full text-[13px]">
              <thead><tr className="text-[12px] text-gray-500 border-b border-gray-200"><th className="text-left px-1 py-1">商品名／発注書</th><th className="text-right px-1 py-1 w-16">今の数量</th><th className="text-right px-1 py-1 w-24">新しい数量</th></tr></thead>
              <tbody>
                {poFix.items.map(r => (
                  <tr key={r.plId} className="border-b border-gray-100">
                    <td className="px-1 py-1">{r.name}<div className="text-[11px] text-gray-400">{r.poNumber}（{r.status}）／注文を {r.delta} 減らしました</div></td>
                    <td className="px-1 py-1 text-right tabular-nums">{r.plQty}</td>
                    <td className="px-1 py-1"><input type="number" min={0} value={r.newQty} onChange={e => setPoFix(prev => prev ? { ...prev, items: prev.items.map(x => x.plId === r.plId ? { ...x, newQty: e.target.value } : x) } : prev)} className="w-full px-2 py-1 border border-gray-300 rounded text-right" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="flex justify-end gap-2">
              <button onClick={() => { const after = poFix.after; setPoFix(null); if (after) setPostAdd(after); else router.push(backTo) }} disabled={postBusy} className="px-4 py-2 text-sm text-gray-600 bg-white border border-gray-200 rounded hover:bg-gray-50">直さない</button>
              <button onClick={submitPoFix} disabled={postBusy} className="px-5 py-2 text-sm font-bold bg-blue-600 text-white rounded hover:bg-blue-700 disabled:bg-gray-300">{postBusy ? "処理中…" : "発注書も直す"}</button>
            </div>
          </div>
        </div>
      )}

      {postAdd && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: "rgba(0,0,0,0.4)" }}>
          <div className="bg-white rounded-lg shadow-xl w-full max-w-xl p-4 space-y-3">
            <div className="font-bold text-gray-900">追加した商品・個数を増やした商品を、発注しますか？</div>
            <p className="text-xs text-gray-600">この注文は、受注処理が済んでいるので、受注処理の画面には出ません。ここで、発注する数を決めてください（在庫があっても、発注できます）。0 にすると、発注しません。</p>
            <table className="w-full text-[13px]">
              <thead><tr className="text-[12px] text-gray-500 border-b border-gray-200"><th className="text-left px-1 py-1">商品名</th><th className="text-right px-1 py-1 w-14">注文</th><th className="text-right px-1 py-1 w-14">在庫</th><th className="text-right px-1 py-1 w-24">発注する数</th></tr></thead>
              <tbody>
                {postAdd.map(r => (
                  <tr key={r.id} className="border-b border-gray-100">
                    <td className="px-1 py-1">{r.name}</td>
                    <td className="px-1 py-1 text-right tabular-nums">{r.orderQty}{r.delta ? <span className="text-orange-600">（＋{r.delta}）</span> : null}</td>
                    <td className="px-1 py-1 text-right tabular-nums">{r.stock == null ? "−" : r.stock}</td>
                    <td className="px-1 py-1"><input type="number" min={0} value={r.qty} onChange={e => setPostAdd(prev => prev ? prev.map(x => x.id === r.id ? { ...x, qty: e.target.value } : x) : prev)} className="w-full px-2 py-1 border border-gray-300 rounded text-right" /></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="text-[11px] text-gray-500">初めに入っている数は、「注文数 − 在庫」（足りない分）です。</p>
            <div className="flex justify-end gap-2">
              <button onClick={() => router.push(backTo)} disabled={postBusy} className="px-4 py-2 text-sm text-gray-600 bg-white border border-gray-200 rounded hover:bg-gray-50">発注しない</button>
              <button onClick={submitPostAdd} disabled={postBusy} className="px-5 py-2 text-sm font-bold bg-blue-600 text-white rounded hover:bg-blue-700 disabled:bg-gray-300">{postBusy ? "処理中…" : "発注プールへ入れる"}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
