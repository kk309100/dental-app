"use client"

// 受注処理ページ（分割納品対応版）
// ・全商品在庫あり + 売上モードON → 納品済み + 請求書 + 在庫減算
// ・一部在庫あり  + 売上モードON → 注文を分割:
//     在庫あり分 → 新規注文（納品済み）+ 請求書 + 在庫減算 + 納品書印刷可
//     在庫不足分 → 元注文（準備中）+ 発注プール
// ・全在庫不足 or 売上モードOFF → 準備中 + 発注プール

import { useEffect, useMemo, useState } from "react"
import { isStockOrderClinic } from "@/lib/stock-order-clinic"
import { withStockFlag } from "@/lib/stock-managed"
import { supabase, fetchAll, fetchAllData } from "@/lib/supabase"
import { poolFromOrders, forceAddOrderItemToPool } from "@/lib/po-pool"
import { reserveOrderStock } from "@/lib/order-stock"
import { fmtYen, calcTax, generateInvoiceNumber, calcDueDate } from "@/lib/invoice"
import ManagedBadge from "@/app/components/ManagedBadge"
import Link from "next/link"
import { sortByInputOrder } from "@/lib/order-item-sort"

// ─── 型定義 ───────────────────────────────────────────────
type Order = {
  id: string; clinic_id: string; status: string
  created_at: string; total_price: number
  delivery_number: string | null; source: string | null; note: string | null
}
type OrderItem = {
  id: string; order_id: string; product_id: string | null
  product_name: string | null; quantity: number; price: number
}
type Product  = { id: string; name: string; stock: number | null; stock_managed?: boolean | null; location?: string | null }
type Clinic   = { id: string; name: string; corporate_name: string | null; clinic_code?: string | null }

type ProcessResult = {
  orderId: string; clinicName: string
  inStockCount: number; shortCount: number
  invoiceNumber: string | null
  newOrderId: string | null
  poolAdded: { supplier_name: string; added_items: number }[]
  skippedNoSupplier: number
  mode: "sold" | "split" | "prepared"
  error: string | null
}

// ─── カラー定数 ───────────────────────────────────────────
const C = {
  green:  { bg: "#dcfce7", color: "#15803d", border: "#86efac" },
  red:    { bg: "#fee2e2", color: "#b91c1c", border: "#fca5a5" },
  yellow: { bg: "#fef3c7", color: "#92400e", border: "#fde68a" },
  blue:   { bg: "#dbeafe", color: "#1e40af", border: "#93c5fd" },
  orange: { bg: "#fff7ed", color: "#9a3412", border: "#fdba74" },
  purple: { bg: "#f5f3ff", color: "#6d28d9", border: "#c4b5fd" },
  teal:   { bg: "#f0fdfa", color: "#0f766e", border: "#5eead4" },
}

export default function OrderProcessPage() {
  const [orders, setOrders]         = useState<Order[]>([])
  const [items, setItems]           = useState<OrderItem[]>([])
  const [products, setProducts]     = useState<Product[]>([])
  const [clinics, setClinics]       = useState<Clinic[]>([])
  const [loading, setLoading]       = useState(true)
  const [processing, setProcessing] = useState<Set<string>>(new Set())
  const [results, setResults]       = useState<ProcessResult[]>([])
  const [showResult, setShowResult] = useState(false)
  const [processingAll, setProcessingAll] = useState(false)
  // 在庫を持たず注文の都度仕入れる運用のため、既定はOFF（すべて準備中止まり）。
  // 在庫数は実態とズレることがあり、ONのままだと在庫あり判定で誤って
  // 自動的に納品済み・請求書発行までされてしまう事故が実際に発生したため、
  // 選択はブラウザに記憶し、うっかり毎回ONに戻らないようにする。
  // 「やり直し用の環境（新しい箱）」だけは、最初から ON にする（NEXT_PUBLIC_ENV_LABEL が入っている環境）。
  // 本番は、これまでどおり OFF が初期値。箱では、以前の記憶（OFF）に引きずられないよう、記憶の名前を別にしている。
  const IS_REDO_ENV = (process.env.NEXT_PUBLIC_ENV_LABEL || "").trim() !== ""
  const SELL_MODE_KEY = IS_REDO_ENV ? "denthub:orders_process_sell_mode:redo" : "denthub:orders_process_sell_mode"
  const [sellMode, setSellModeState] = useState(IS_REDO_ENV)
  useEffect(() => {
    try {
      const saved = localStorage.getItem(SELL_MODE_KEY)
      if (saved !== null) setSellModeState(saved === "1")
    } catch { /* ignore */ }
  }, [])
  function setSellMode(updater: boolean | ((v: boolean) => boolean)) {
    setSellModeState(prev => {
      const next = typeof updater === "function" ? updater(prev) : updater
      try { localStorage.setItem(SELL_MODE_KEY, next ? "1" : "0") } catch { /* ignore */ }
      return next
    })
  }
  const [forcingItemId, setForcingItemId] = useState<string | null>(null)

  useEffect(() => { fetchData() }, [])

  // 手動・自動を問わず、この画面で既に発注プールへ追加した明細
  // （「この注文を処理する」時の自動追加で二重に積まないためのガード）
  const [forcedItemIds, setForcedItemIds] = useState<Set<string>>(new Set())

  // 在庫があっても（不足していても）、この商品だけ個別に数量を指定して発注プールへ入れる
  async function forceOrderItem(itemId: string, productName: string, defaultQty: number) {
    const input = prompt(
      `「${productName}」を発注プールへ追加します。\n発注する数量を入力してください（注文数量: ${defaultQty}個）`,
      String(defaultQty)
    )
    if (input === null) return
    const qty = Number(input)
    if (!Number.isFinite(qty) || qty <= 0) { alert("正しい数量を入力してください"); return }
    setForcingItemId(itemId)
    try {
      const r = await forceAddOrderItemToPool(itemId, undefined, qty, { allowDuplicate: true })
      if (!r.ok) { alert("追加失敗: " + r.error); return }
      setForcedItemIds(prev => new Set(prev).add(itemId))
      alert(`✅ ${r.supplierName} の発注プールに ${qty}個 追加しました。\nこの注文を後で処理しても、この明細は自動追加で重複しません。`)
    } finally {
      setForcingItemId(null)
    }
  }

  // 1つの明細を「在庫から出す分」と「発注する分」に分割する（ワンタッチ）。
  // 例: 注文8個・在庫6個のうち、1個だけ在庫から出荷し、残り7個は発注したい場合。
  // 元の明細は発注分の数量に減らして強制発注し、在庫分は新しい明細として追加する。
  async function splitStockAndOrder(item: OrderItem, productName: string) {
    const st = stockStatus(item)
    const suggested = Math.min(st.stock, item.quantity - 1)
    const input = prompt(
      `「${productName}」を在庫分と発注分に分割します。\n` +
      `在庫から出荷する数量を入力してください（在庫: ${st.stock}個 / 注文: ${item.quantity}個）`,
      String(Math.max(suggested, 0))
    )
    if (input === null) return
    const stockQty = Number(input)
    if (!Number.isFinite(stockQty) || stockQty <= 0 || stockQty >= item.quantity) {
      alert("在庫から出す数量は「1以上、注文数量未満」で入力してください。")
      return
    }
    if (stockQty > st.stock) {
      alert(`在庫（${st.stock}個）を超える数量は指定できません。`)
      return
    }
    const orderQty = item.quantity - stockQty
    setForcingItemId(item.id)
    try {
      // 1. 元の明細は発注分の数量に減らす
      const { error: e1 } = await supabase.from("order_items").update({ quantity: orderQty }).eq("id", item.id)
      if (e1) { alert("分割に失敗しました: " + e1.message); return }
      // 2. 在庫分の新しい明細を追加
      const { error: e2 } = await supabase.from("order_items").insert({
        order_id: item.order_id, product_id: item.product_id, product_name: item.product_name, quantity: stockQty, price: item.price,
      })
      if (e2) { alert("分割に失敗しました: " + e2.message); return }
      // 3. 発注分（元の明細）を強制発注
      const r = await forceAddOrderItemToPool(item.id, undefined, orderQty)
      if (r.ok) setForcedItemIds(prev => new Set(prev).add(item.id))
      await fetchData()
      alert(`✅ 在庫分 ${stockQty}個／発注分 ${orderQty}個 に分割しました。${r.ok ? "発注分はプールに追加済みです。" : "\n⚠発注プールへの追加に失敗: " + r.error}`)
    } finally {
      setForcingItemId(null)
    }
  }

  async function fetchData() {
    setLoading(true)
    const [o, i, p, c] = await Promise.all([
      supabase.from("orders")
        .select("id,clinic_id,status,created_at,total_price,delivery_number,source,note")
        .in("status", ["注文受付", "確認中"])
        .order("created_at", { ascending: true })
        .limit(200),
      // 注文明細は1000件を超えるため、全件ページング取得する（.limit だけだと新しい注文の明細が欠ける）
      fetchAllData("order_items", "id,order_id,product_id,product_name,quantity,price"),
      // products は1万件超あるため、Supabase既定の1000件上限に引っかからないよう fetchAll でページング取得する
      fetchAll("products", "id,name,stock,stock_managed,location"),
      supabase.from("clinics").select("id,name,corporate_name,clinic_code").limit(50000),
    ])
    setOrders((o.data as Order[]) || [])
    setItems(sortByInputOrder((i.data as OrderItem[]) || []))
    setProducts(withStockFlag(p as Product[]))
    setClinics((c.data as Clinic[]) || [])
    setLoading(false)
  }

  const productById  = useMemo(() => new Map(products.map(p => [p.id, p])), [products])
  const clinicById   = useMemo(() => new Map(clinics.map(c => [c.id, c])), [clinics])
  const itemsByOrder = useMemo(() => {
    const m = new Map<string, OrderItem[]>()
    for (const it of items) {
      if (!m.has(it.order_id)) m.set(it.order_id, [])
      m.get(it.order_id)!.push(it)
    }
    return m
  }, [items])

  function stockStatus(item: OrderItem) {
    const p = item.product_id ? productById.get(item.product_id) : null
    const stock = Number(p?.stock || 0)
    const need  = Number(item.quantity || 0)
    // 「※在庫分発注用」の医院の注文は、自社の在庫を補充するための発注なので、在庫があっても、注文数をそのまま発注する（納品はしない）
    const clinicId = orders.find(o => o.id === item.order_id)?.clinic_id
    if (clinicId && isStockOrderClinic(clinicById.get(clinicId))) return { ok: false, stock, short: need }
    return { ok: stock >= need, stock, short: Math.max(0, need - Math.max(0, stock)) }
  }

  // 在庫はあるが、今回はあえて納品したくない明細（社内判断・保留在庫など）。
  // DBには保存せず、この画面での処理判断にのみ使う一時的なチェック。
  const [excludedItemIds, setExcludedItemIds] = useState<Set<string>>(new Set())
  async function toggleExcluded(itemId: string, productName: string) {
    const willExclude = !excludedItemIds.has(itemId)
    setExcludedItemIds(prev => {
      const n = new Set(prev)
      willExclude ? n.add(itemId) : n.delete(itemId)
      return n
    })
    // 強制発注にチェックを入れた時だけ、在庫があっても自動で発注プールへ追加する
    // （チェックを外しても、既に追加したプール明細は自動では取り消さない。
    //   取り消したい場合は発注プール画面から手動で削除してもらう）
    if (willExclude && !forcedItemIds.has(itemId)) {
      setForcedItemIds(prev => new Set(prev).add(itemId))
      const r = await forceAddOrderItemToPool(itemId)
      if (!r.ok) {
        alert(`「${productName}」の自動発注に失敗しました: ${r.error}\nお手数ですが「強制発注」ボタンから手動で追加してください。`)
        setForcedItemIds(prev => { const n = new Set(prev); n.delete(itemId); return n })
      }
    }
  }
  // 実際の処理判断に使う「在庫OKか」。在庫はあっても除外チェックが付いていれば不足扱いにする。
  function effectiveOk(item: OrderItem) {
    return stockStatus(item).ok && !excludedItemIds.has(item.id)
  }

  function orderStockSummary(orderId: string) {
    const its = itemsByOrder.get(orderId) || []
    let inStock = 0, short = 0
    for (const it of its) { effectiveOk(it) ? inStock++ : short++ }
    return { inStock, short, total: its.length }
  }

  // ─── 在庫減算 ─────────────────────────────────────────
  // 売上処理で、すぐ納品するときの在庫減算。最新の在庫を読み直して引き、引いた数を明細に覚え、履歴を残す
  async function deductStock(orderItems: OrderItem[], slipNo?: string | null) {
    for (const it of orderItems) {
      if (!it.product_id) continue
      const { data: cur } = await supabase.from("products").select("stock,stock_managed").eq("id", it.product_id).single()
      if (cur?.stock_managed === false) continue   // 「在庫管理しない」商品は、在庫を引かない
      const q = Number(it.quantity)
      const before = Number(cur?.stock || 0)
      const after = before - q
      await supabase.from("products").update({ stock: after }).eq("id", it.product_id)
      await supabase.from("order_items").update({ stock_deducted: q }).eq("id", it.id)
      try {
        await supabase.from("stock_movements").insert({
          product_id: it.product_id, movement_type: "出庫", quantity: -q, before_stock: before, after_stock: after,
          ref_type: "order_item", ref_id: it.id, reason: `売上処理 ${slipNo || ""}`.trim(),
        })
      } catch { /* 履歴テーブルが無い環境ではスキップ */ }
    }
  }

  // 在庫を引いたあと、この画面が持っている在庫の数を、最新にする（次の注文の判定が、古い数のままにならないように）
  async function refreshStocks(productIds: (string | null)[]) {
    const ids = Array.from(new Set(productIds.filter(Boolean) as string[]))
    if (ids.length === 0) return
    const { data } = await supabase.from("products").select("id,stock").in("id", ids)
    if (!data) return
    const m = new Map(data.map(d => [d.id, Number(d.stock || 0)]))
    setProducts(prev => prev.map(p => m.has(p.id) ? { ...p, stock: m.get(p.id)! } : p))
  }

  // ─── 請求書作成 ────────────────────────────────────────
  async function createInvoiceForOrder(
    order: { id: string; clinic_id: string; delivery_number: string | null },
    its: OrderItem[]
  ): Promise<{ invoiceId: string; invoiceNumber: string }> {
    const subtotal = its.reduce((s, it) => s + Number(it.price || 0) * Number(it.quantity || 0), 0)
    const tax      = calcTax(subtotal)
    const total    = subtotal + tax
    const now      = new Date()
    const invoice_number = await generateInvoiceNumber(now)
    const { data: inv, error: ie } = await supabase.from("invoices").insert({
      clinic_id:      order.clinic_id,
      invoice_number,
      issue_date:     now.toISOString().slice(0, 10),
      due_date:       calcDueDate(now),
      subtotal, tax, total,
      status:        "issued",
      notes:         `注文 ${order.delivery_number || order.id.slice(0, 8)} より自動作成`,
    }).select().single()
    if (ie || !inv) throw new Error("請求書作成失敗: " + (ie?.message || ""))
    return { invoiceId: inv.id as string, invoiceNumber: invoice_number }
  }

  // ─── 分割納品 ──────────────────────────────────────────
  // 在庫あり品 → 新規注文（納品済み）＋請求書＋在庫減算
  // 在庫不足品 → 元注文（準備中）＋発注プール
  async function splitAndDeliver(
    order: Order,
    its: OrderItem[]
  ): Promise<{ invoiceNumber: string; newOrderId: string; poolAdded: ProcessResult["poolAdded"]; skippedNoSupplier: number }> {
    const inStockItems = its.filter(it => effectiveOk(it))
    const shortItems   = its.filter(it => !effectiveOk(it))

    // 1. 在庫あり品用の新規注文を作成
    const inStockSubtotal = inStockItems.reduce((s, it) => s + Number(it.price || 0) * Number(it.quantity || 0), 0)
    const now = new Date()
    const { data: newOrder, error: noe } = await supabase.from("orders").insert({
      clinic_id:       order.clinic_id,
      status:          "納品済み",
      total_price:     inStockSubtotal,
      delivery_number: (order.delivery_number || order.id.slice(0, 8)) + "-A",
      source:          order.source,
      note:            `${order.note ? order.note + " " : ""}（分割納品：在庫あり分）`,
      delivered_at:    now.toISOString(),
    }).select().single()
    if (noe || !newOrder) throw new Error("分割注文作成失敗: " + noe?.message)

    // 2. 在庫あり品の order_items を新注文へ移動
    const { error: mve } = await supabase.from("order_items")
      .update({ order_id: newOrder.id })
      .in("id", inStockItems.map(it => it.id))
    if (mve) throw new Error("明細移動失敗: " + mve.message)

    // 3. 請求書を作成して新注文に紐付け
    const { invoiceId, invoiceNumber } = await createInvoiceForOrder(newOrder, inStockItems)
    await supabase.from("orders").update({ invoice_id: invoiceId }).eq("id", newOrder.id)

    // 4. 在庫を減算
    await deductStock(inStockItems, newOrder.delivery_number)

    // 5. 元注文を在庫不足品のみ「準備中」に更新
    const shortSubtotal = shortItems.reduce((s, it) => s + Number(it.price || 0) * Number(it.quantity || 0), 0)
    await supabase.from("orders").update({
      status:      "準備中",
      total_price: shortSubtotal,
      note:        `${order.note ? order.note + " " : ""}（分割納品：発注待ち分）`,
    }).eq("id", order.id)

    // 6. 在庫不足分を発注プールへ
    let poolAdded: ProcessResult["poolAdded"] = []
    let skippedNoSupplier = 0
    if (shortItems.length > 0) {
      const r = await poolFromOrders([order.id], undefined, forcedItemIds)
      poolAdded = r.pos.map(p => ({ supplier_name: p.supplier_name, added_items: p.added_items }))
      skippedNoSupplier = r.skippedNoSupplier
    }

    return { invoiceNumber, newOrderId: newOrder.id, poolAdded, skippedNoSupplier }
  }

  // ─── 1件処理 ────────────────────────────────────────────
  async function processOrder(order: Order) {
    if (processing.has(order.id)) return
    setProcessing(prev => new Set([...prev, order.id]))

    try {
      const clinicName = clinicById.get(order.clinic_id)?.name || "(不明)"
      const summary    = orderStockSummary(order.id)
      const its        = itemsByOrder.get(order.id) || []
      const allInStock = summary.short === 0 && summary.total > 0
      const hasInStock = summary.inStock > 0
      const hasShort   = summary.short > 0

      let invoiceNumber: string | null = null
      let newOrderId: string | null = null
      let poolAdded: ProcessResult["poolAdded"] = []
      let skippedNoSupplier = 0
      let mode: ProcessResult["mode"] = "prepared"

      if (sellMode && allInStock) {
        // ── 全在庫あり → 納品済み + 請求書 + 在庫減算 ──
        const res = await createInvoiceForOrder(order, its)
        invoiceNumber = res.invoiceNumber
        await supabase.from("orders").update({
          status:       "納品済み",
          delivered_at: new Date().toISOString(),
          invoice_id:   res.invoiceId,
        }).eq("id", order.id)
        await deductStock(its, order.delivery_number)
        mode = "sold"

      } else if (sellMode && hasInStock && hasShort) {
        // ── 一部在庫あり → 分割納品 ─────────────────
        const res = await splitAndDeliver(order, its)
        invoiceNumber     = res.invoiceNumber
        newOrderId        = res.newOrderId
        poolAdded         = res.poolAdded
        skippedNoSupplier = res.skippedNoSupplier
        mode = "split"

      } else {
        // ── 準備中 + 発注プール ───────────────────────
        await supabase.from("orders").update({ status: "準備中" }).eq("id", order.id)
        if (hasShort) {
          const r = await poolFromOrders([order.id], undefined, forcedItemIds)
          poolAdded = r.pos.map(p => ({ supplier_name: p.supplier_name, added_items: p.added_items }))
          skippedNoSupplier = r.skippedNoSupplier
        }
        // 発注の判断（上）のあとで、在庫がある行の分を、在庫から引いて確保する（引いた数は、明細に覚え、履歴を残す）。「強制発注」にチェックした行は、引かない
        const rv = await reserveOrderStock(order.id, "受注処理（在庫を確保）", Array.from(excludedItemIds))
        if (rv.errors.length) throw new Error("在庫の確保で問題がありました:\n" + rv.errors.join("\n"))
        mode = "prepared"
      }
      await refreshStocks(its.map(it => it.product_id))

      setResults(prev => [...prev, {
        orderId: order.id, clinicName,
        inStockCount: summary.inStock, shortCount: summary.short,
        invoiceNumber, newOrderId, poolAdded, skippedNoSupplier, mode, error: null,
      }])
      setShowResult(true)
      setOrders(prev => prev.filter(o => o.id !== order.id))

    } catch (e) {
      setResults(prev => [...prev, {
        orderId: order.id,
        clinicName: clinicById.get(order.clinic_id)?.name || "(不明)",
        inStockCount: 0, shortCount: 0,
        invoiceNumber: null, newOrderId: null, poolAdded: [], skippedNoSupplier: 0,
        mode: "prepared", error: (e as Error).message,
      }])
      setShowResult(true)
    } finally {
      setProcessing(prev => { const n = new Set(prev); n.delete(order.id); return n })
    }
  }

  async function processAll() {
    if (orders.length === 0) return
    const allInCount   = orders.filter(o => { const s = orderStockSummary(o.id); return s.short === 0 }).length
    const partialCount = orders.filter(o => { const s = orderStockSummary(o.id); return s.inStock > 0 && s.short > 0 }).length
    const shortOnlyCount = orders.filter(o => { const s = orderStockSummary(o.id); return s.inStock === 0 }).length
    const msg = sellMode
      ? `新着注文 ${orders.length}件 をまとめて処理します。\n\n`
        + (allInCount > 0      ? `💰 全在庫あり ${allInCount}件 → 納品済み＋請求書\n` : "")
        + (partialCount > 0    ? `📦 一部在庫あり ${partialCount}件 → 分割（在庫あり分を即納品）\n` : "")
        + (shortOnlyCount > 0  ? `⚠️ 全在庫なし ${shortOnlyCount}件 → 準備中＋発注プール\n` : "")
        + "\nよろしいですか？"
      : `新着注文 ${orders.length}件 をまとめて「準備中」にします。\nよろしいですか？`
    if (!confirm(msg)) return
    setProcessingAll(true)
    for (const order of [...orders]) { await processOrder(order) }
    setProcessingAll(false)
  }

  function clinicLabel(clinicId: string) {
    const c = clinicById.get(clinicId)
    return c?.corporate_name ? `${c.corporate_name} ${c.name}` : (c?.name || "(医院不明)")
  }
  function fmtDateTime(iso: string) {
    const d = new Date(iso)
    return `${d.getMonth()+1}/${d.getDate()} ${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`
  }

  if (loading) return (
    <div style={{ textAlign: "center", padding: 60, color: "#9ca3af" }}>
      <div style={{ fontSize: 32, marginBottom: 8 }}>⏳</div>読み込み中…
    </div>
  )

  return (
    <div style={{ maxWidth: 860 }}>

      {/* ─── ヘッダー ──────────────────────────────── */}
      <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16, flexWrap: "wrap" }}>
        <div>
          <h1 style={{ fontSize: 20, fontWeight: 800, color: "#111827", margin: 0 }}>📥 受注処理</h1>
          <p style={{ fontSize: 12, color: "#6b7280", margin: "2px 0 0" }}>
            在庫あり分は即座に納品書作成、不足分は発注後に後納品
          </p>
        </div>
        <div style={{ marginLeft: "auto", display: "flex", gap: 8, flexWrap: "wrap" }}>
          <Link href="/admin/orders"><button style={btnGray}>注文一覧</button></Link>
          <Link href="/admin/deliveries"><button style={btnGray}>📋 納品書一覧</button></Link>
          <Link href="/admin/shipping"><button style={btnBlue}>🚚 出荷準備</button></Link>
          <Link href="/admin/invoices"><button style={btnPurple}>🧾 請求書一覧</button></Link>
          <Link href="/admin/purchase-orders/pool"><button style={btnOrange}>📦 発注プール</button></Link>
        </div>
      </div>

      {/* ─── 売上モード切替 ─────────────────────────── */}
      <div style={{
        display: "flex", alignItems: "center", gap: 14,
        background: sellMode ? "#fdf4ff" : "#f9fafb",
        border: `2px solid ${sellMode ? "#d8b4fe" : "#e5e7eb"}`,
        borderRadius: 12, padding: "12px 18px", marginBottom: 18, flexWrap: "wrap",
      }}>
        <div style={{ fontSize: 22 }}>{sellMode ? "💰" : "📋"}</div>
        <div style={{ flex: 1 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: "#111827" }}>
            {sellMode ? "売上処理モード（ON）" : "出荷準備モード"}
          </div>
          <div style={{ fontSize: 12, color: "#6b7280", marginTop: 2 }}>
            {sellMode
              ? "在庫あり品 → 即座に納品書＋請求書作成。一部在庫不足の注文も在庫あり分だけ先に納品 ⚠️在庫数が実態とズレていると誤って納品済みになるためご注意ください"
              : "すべての注文を「準備中」にします（請求書・納品書は後で作成）"}
          </div>
        </div>
        <button
          data-testid="sell-mode-toggle"
          onClick={() => setSellMode(v => !v)}
          style={{
            position: "relative", width: 52, height: 28,
            borderRadius: 14, border: "none", cursor: "pointer",
            background: sellMode ? "#9333ea" : "#d1d5db",
            transition: "background 0.2s", flexShrink: 0,
          }}>
          <span style={{
            position: "absolute", top: 3,
            left: sellMode ? 26 : 4,
            width: 22, height: 22, borderRadius: "50%",
            background: "#fff", transition: "left 0.2s",
            boxShadow: "0 1px 3px rgba(0,0,0,0.2)",
          }} />
        </button>
        <div style={{ fontSize: 12, color: sellMode ? "#7c3aed" : "#6b7280", fontWeight: 600 }}>
          {sellMode ? "ON" : "OFF"}
        </div>
      </div>

      {/* ─── 件数バナー ────────────────────────────── */}
      {orders.length > 0 ? (
        <div style={{
          display: "flex", alignItems: "center", gap: 16,
          background: "#fff7ed", border: "2px solid #fdba74",
          borderRadius: 12, padding: "14px 20px", marginBottom: 20, flexWrap: "wrap",
        }}>
          <div style={{ fontSize: 28 }}>📋</div>
          <div>
            <div style={{ fontSize: 18, fontWeight: 800, color: "#9a3412" }}>
              新着注文 {orders.length}件
            </div>
            <div style={{ fontSize: 12, color: "#c2410c", marginTop: 2 }}>
              {orders.filter(o => { const s = orderStockSummary(o.id); return s.short === 0 }).length}件：全在庫あり
              {" ／ "}
              {orders.filter(o => { const s = orderStockSummary(o.id); return s.inStock > 0 && s.short > 0 }).length}件：一部在庫不足（分割納品可）
              {" ／ "}
              {orders.filter(o => { const s = orderStockSummary(o.id); return s.inStock === 0 }).length}件：全在庫不足
            </div>
          </div>
          <button
            onClick={processAll}
            disabled={processingAll}
            style={{
              marginLeft: "auto", padding: "10px 20px",
              borderRadius: 10, border: "none",
              background: processingAll ? "#d1d5db" : "#ea580c",
              color: "#fff", fontSize: 14, fontWeight: 700,
              cursor: processingAll ? "not-allowed" : "pointer", whiteSpace: "nowrap",
            }}>
            {processingAll ? "処理中…" : `⚡ ${orders.length}件まとめて処理`}
          </button>
        </div>
      ) : (
        <div style={{
          textAlign: "center", padding: "48px 24px",
          background: "#f0fdf4", border: "2px solid #86efac",
          borderRadius: 16, marginBottom: 20,
        }}>
          <div style={{ fontSize: 40, marginBottom: 8 }}>✅</div>
          <div style={{ fontSize: 16, fontWeight: 700, color: "#15803d" }}>新着注文はありません</div>
          <div style={{ fontSize: 12, color: "#16a34a", marginTop: 4 }}>すべての受注が処理済みです</div>
          <div style={{ marginTop: 16, display: "flex", gap: 10, justifyContent: "center", flexWrap: "wrap" }}>
            <Link href="/admin/deliveries"><button style={btnGray}>📋 納品書一覧</button></Link>
            <Link href="/admin/shipping"><button style={btnBlue}>🚚 出荷準備を確認</button></Link>
            <Link href="/admin/invoices"><button style={btnPurple}>🧾 請求書一覧</button></Link>
            <Link href="/admin/purchase-orders/pool"><button style={btnOrange}>📦 発注プールを確認</button></Link>
          </div>
        </div>
      )}

      {/* ─── 注文カード ────────────────────────────── */}
      <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
        {orders.map(order => {
          const its     = itemsByOrder.get(order.id) || []
          const summary = orderStockSummary(order.id)
          const allIn   = summary.short === 0 && summary.total > 0
          const partial = summary.inStock > 0 && summary.short > 0
          const isProc  = processing.has(order.id)

          const predictMode = sellMode
            ? allIn ? "sold" : partial ? "split" : "prepared"
            : "prepared"

          const modeStyle = {
            sold:     { bg: "#faf5ff", border: "#d8b4fe", btnBg: "#9333ea",
                        badge: "💰 全品即納品", badgeC: "#7c3aed", badgeBg: "#e9d5ff" },
            split:    { bg: "#f0fdfa", border: "#5eead4", btnBg: "#0d9488",
                        badge: "📦 在庫あり分のみ先納品", badgeC: "#0f766e", badgeBg: "#ccfbf1" },
            prepared: { bg: "#f9fafb", border: "#e5e7eb", btnBg: "#059669",
                        badge: "", badgeC: "", badgeBg: "" },
          }[predictMode]

          return (
            <div key={order.id} data-testid={`order-card-${order.id}`} style={{
              background: "#fff",
              border: `2px solid ${modeStyle.border}`,
              borderRadius: 14, overflow: "hidden",
              opacity: isProc ? 0.6 : 1,
            }}>
              {/* カードヘッダー */}
              <div style={{
                display: "flex", alignItems: "center", gap: 10,
                padding: "12px 16px", background: modeStyle.bg,
                borderBottom: `1px solid ${modeStyle.border}`, flexWrap: "wrap",
              }}>
                {modeStyle.badge && (
                  <span style={{
                    fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 999,
                    background: modeStyle.badgeBg, color: modeStyle.badgeC,
                  }}>
                    {modeStyle.badge}
                  </span>
                )}
                <span style={{
                  fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 999,
                  ...(order.source === "admin" ? C.yellow : C.blue),
                }}>
                  {order.source === "admin" ? "📞 電話/口頭" : "🏥 Web注文"}
                </span>
                <span style={{ fontSize: 14, fontWeight: 700, color: "#111827" }}>
                  {clinicLabel(order.clinic_id)}
                </span>
                <span style={{ fontSize: 12, color: "#9ca3af" }}>{fmtDateTime(order.created_at)}</span>
                <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                  {summary.inStock > 0 && (
                    <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 999, ...C.green }}>
                      ✅ 在庫あり {summary.inStock}品
                    </span>
                  )}
                  {summary.short > 0 && (
                    <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 999, ...C.red }}>
                      ❌ 在庫不足 {summary.short}品
                    </span>
                  )}
                </span>
              </div>

              {/* 商品明細 */}
              <div style={{ padding: "10px 16px" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                  <thead>
                    <tr style={{ borderBottom: "1px solid #f3f4f6" }}>
                      <th style={thStyle}>商品名</th>
                      <th style={{ ...thStyle, textAlign: "right", width: 50 }}>数量</th>
                      <th style={{ ...thStyle, textAlign: "right", width: 70 }}>単価</th>
                      <th style={{ ...thStyle, textAlign: "center", width: 120 }}>在庫状況</th>
                      {predictMode === "split" && (
                        <th style={{ ...thStyle, textAlign: "center", width: 70 }}>今回の処理</th>
                      )}
                      <th style={{ ...thStyle, textAlign: "center", width: 130 }}>発注</th>
                    </tr>
                  </thead>
                  <tbody>
                    {its.map(it => {
                      const st = stockStatus(it)
                      const excluded = excludedItemIds.has(it.id)
                      const effOk = st.ok && !excluded
                      return (
                        <tr key={it.id} style={{
                          borderBottom: "1px solid #f9fafb",
                          background: predictMode === "split"
                            ? (effOk ? "#f0fdf4" : "#fff5f5")
                            : "transparent",
                          opacity: excluded ? 0.7 : 1,
                        }}>
                          <td style={{ padding: "6px 6px", color: "#111827" }}>
                            {it.product_name || "(商品名なし)"}
                            <ManagedBadge location={it.product_id ? productById.get(it.product_id)?.location : null} />
                          </td>
                          <td style={{ padding: "6px 6px", textAlign: "right", fontWeight: 600 }}>{it.quantity}</td>
                          <td style={{ padding: "6px 6px", textAlign: "right", color: "#6b7280" }}>
                            {it.price > 0 ? fmtYen(it.price) : "—"}
                          </td>
                          <td style={{ padding: "6px 6px", textAlign: "center" }}>
                            {st.ok
                              ? <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 999, ...C.green }}>✅ 在庫{st.stock}</span>
                              : <span style={{ fontSize: 11, fontWeight: 700, padding: "2px 8px", borderRadius: 999, ...C.red }}>❌ {st.short}個不足</span>
                            }
                            {it.product_id && (
                              <label style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 3, marginTop: 3, fontSize: 11, color: "#9a3412", cursor: "pointer", userSelect: "none" }}>
                                <input type="checkbox" checked={excluded} onChange={() => toggleExcluded(it.id, it.product_name || "(不明)")} style={{ cursor: "pointer" }} />
                                強制発注{excluded && forcedItemIds.has(it.id) && "（発注済）"}
                              </label>
                            )}
                          </td>
                          {predictMode === "split" && (
                            <td style={{ padding: "6px 6px", textAlign: "center" }}>
                              {effOk
                                ? <span style={{ fontSize: 11, fontWeight: 700, color: "#0f766e" }}>今回納品 →</span>
                                : excluded
                                ? <span style={{ fontSize: 11, fontWeight: 700, color: "#9a3412" }}>強制発注（在庫あり）</span>
                                : <span style={{ fontSize: 11, fontWeight: 700, color: "#b91c1c" }}>発注後に納品</span>
                              }
                            </td>
                          )}
                          <td style={{ padding: "6px 6px", textAlign: "center" }}>
                            {it.product_id && (
                              forcedItemIds.has(it.id) ? (
                                <span style={{ fontSize: 11, fontWeight: 700, color: "#0f766e" }} title="この明細は既に発注プールへ追加済みです。「この注文を処理する」時の自動追加とは重複しません。">
                                  ✅ 発注済み
                                </span>
                              ) : (
                                <button
                                  onClick={() => forceOrderItem(it.id, it.product_name || "(不明)", Number(it.quantity || 0))}
                                  disabled={forcingItemId === it.id}
                                  style={{
                                    fontSize: 13, fontWeight: 700, padding: "6px 12px", borderRadius: 6, whiteSpace: "nowrap", display: "block", margin: "0 auto",
                                    border: "1px solid #fdba74", background: "#fff7ed", color: "#9a3412",
                                    cursor: "pointer", opacity: forcingItemId === it.id ? 0.5 : 1,
                                  }}
                                  title="数量を指定して発注プールへ追加する">
                                  {forcingItemId === it.id ? "…" : "強制発注"}
                                </button>
                              )
                            )}
                            {it.product_id && !st.ok && st.stock > 0 && !forcedItemIds.has(it.id) && (
                              <button
                                onClick={() => splitStockAndOrder(it, it.product_name || "(不明)")}
                                disabled={forcingItemId === it.id}
                                style={{
                                  fontSize: 13, fontWeight: 700, padding: "6px 12px", borderRadius: 6, whiteSpace: "nowrap", margin: "6px auto 0",
                                  border: "1px solid #93c5fd", background: "#eff6ff", color: "#1d4ed8",
                                  cursor: "pointer", opacity: forcingItemId === it.id ? 0.5 : 1, display: "block",
                                }}
                                title="在庫から一部だけ出荷し、残りを発注する">
                                {forcingItemId === it.id ? "…" : "在庫/発注 分割"}
                              </button>
                            )}
                          </td>
                        </tr>
                      )
                    })}
                    {its.length === 0 && (
                      <tr><td colSpan={predictMode === "split" ? 6 : 5} style={{ padding: "12px 6px", textAlign: "center", color: "#9ca3af", fontSize: 12 }}>明細なし</td></tr>
                    )}
                  </tbody>
                </table>
                {order.note && (
                  <div style={{ marginTop: 8, padding: "6px 10px", background: "#fefce8", border: "1px solid #fde68a", borderRadius: 6, fontSize: 12, color: "#92400e" }}>
                    💬 {order.note}
                  </div>
                )}
              </div>

              {/* カードフッター */}
              <div style={{
                display: "flex", alignItems: "center", gap: 10,
                padding: "10px 16px", background: modeStyle.bg,
                borderTop: `1px solid ${modeStyle.border}`, flexWrap: "wrap",
              }}>
                <div style={{ fontSize: 12, color: "#6b7280" }}>
                  {predictMode === "sold"
                    ? "全商品が在庫あり → 納品済み・請求書・在庫減算を自動処理"
                    : predictMode === "split"
                    ? `在庫あり${summary.inStock}品を先に納品（納品書＋請求書作成）、在庫不足${summary.short}品は発注後に改めて納品`
                    : "「準備中」に変更・在庫不足分は発注プールへ"}
                </div>
                <button
                  onClick={() => processOrder(order)}
                  disabled={isProc}
                  style={{
                    marginLeft: "auto", padding: "8px 18px",
                    borderRadius: 8, border: "none",
                    background: isProc ? "#d1d5db" : modeStyle.btnBg,
                    color: "#fff", fontSize: 13, fontWeight: 700,
                    cursor: isProc ? "not-allowed" : "pointer", whiteSpace: "nowrap",
                  }}>
                  {isProc ? "処理中…"
                    : predictMode === "sold"    ? "💰 売上処理する →"
                    : predictMode === "split"   ? "📦 分割して納品する →"
                    : "この注文を処理する →"}
                </button>
              </div>
            </div>
          )
        })}
      </div>

      {/* ─── 処理結果モーダル ───────────────────────── */}
      {showResult && results.length > 0 && (
        <div style={{
          position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)",
          display: "flex", alignItems: "center", justifyContent: "center",
          zIndex: 9999, padding: 16,
        }}>
          <div style={{
            background: "#fff", borderRadius: 16,
            maxWidth: 560, width: "100%", maxHeight: "80vh", overflowY: "auto",
            boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
          }}>
            <div style={{
              padding: "16px 20px 12px", borderBottom: "1px solid #e5e7eb",
              display: "flex", alignItems: "center", gap: 10,
            }}>
              <span style={{ fontSize: 20 }}>✅</span>
              <span style={{ fontSize: 16, fontWeight: 800 }}>処理完了 {results.length}件</span>
            </div>

            <div style={{ padding: "12px 20px", display: "flex", flexDirection: "column", gap: 12 }}>
              {results.map((r, i) => (
                <div key={i} style={{
                  padding: "12px 14px",
                  background: r.error ? "#fff5f5" : r.mode === "sold" ? "#faf5ff" : r.mode === "split" ? "#f0fdfa" : "#f9fafb",
                  border: `1px solid ${r.error ? "#fca5a5" : r.mode === "sold" ? "#d8b4fe" : r.mode === "split" ? "#5eead4" : "#e5e7eb"}`,
                  borderRadius: 10,
                }}>
                  <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 6 }}>
                    {r.error ? "❌" : r.mode === "sold" ? "💰" : r.mode === "split" ? "📦" : "🚚"} {r.clinicName}
                  </div>
                  {r.error ? (
                    <div style={{ fontSize: 12, color: "#dc2626" }}>エラー: {r.error}</div>
                  ) : (
                    <div style={{ fontSize: 12, color: "#374151", lineHeight: 2 }}>
                      {r.mode === "sold" && (
                        <>
                          <div>✅ 全{r.inStockCount}品 → <strong>納品済み</strong>（在庫減算・納品書作成済）</div>
                          {r.invoiceNumber && (
                            <div>🧾 請求書：<strong style={{ color: "#7c3aed" }}>{r.invoiceNumber}</strong></div>
                          )}
                        </>
                      )}
                      {r.mode === "split" && (
                        <>
                          <div>✅ 在庫あり <strong>{r.inStockCount}品</strong> → 新規注文（納品済み）に分割・在庫減算済</div>
                          {r.invoiceNumber && (
                            <div>🧾 請求書：<strong style={{ color: "#0f766e" }}>{r.invoiceNumber}</strong></div>
                          )}
                          <div>⚠️ 在庫不足 <strong>{r.shortCount}品</strong> → 元注文（準備中）に残し発注プールへ</div>
                          {r.poolAdded.map((p, j) => (
                            <span key={j} style={{ marginRight: 6, padding: "1px 6px", background: "#fff7ed", borderRadius: 4, fontSize: 11, color: "#9a3412" }}>
                              {p.supplier_name} {p.added_items}品
                            </span>
                          ))}
                          {r.skippedNoSupplier > 0 && (
                            <div style={{ color: "#b45309", marginTop: 2 }}>⚠️ うち仕入先未定 {r.skippedNoSupplier}品 →「仕入先未定」としてプールへ（発注プール画面で仕入先を設定してください）</div>
                          )}
                        </>
                      )}
                      {r.mode === "prepared" && (
                        <>
                          {r.inStockCount > 0 && <div>🚚 在庫あり <strong>{r.inStockCount}品</strong> → 出荷準備へ</div>}
                          {r.shortCount > 0 && (
                            <div>📦 在庫不足 <strong>{r.shortCount}品</strong> → 発注プールへ
                              {r.poolAdded.map((p, j) => (
                                <span key={j} style={{ marginLeft: 6, padding: "1px 6px", background: "#fff7ed", borderRadius: 4, fontSize: 11, color: "#9a3412" }}>
                                  {p.supplier_name} {p.added_items}品
                                </span>
                              ))}
                            </div>
                          )}
                          {r.skippedNoSupplier > 0 && (
                            <div style={{ color: "#b45309" }}>⚠️ うち仕入先未定 {r.skippedNoSupplier}品 → プールで要設定</div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              ))}
            </div>

            <div style={{
              padding: "12px 20px 16px", borderTop: "1px solid #e5e7eb",
              display: "flex", gap: 10, flexWrap: "wrap",
            }}>
              {(results.some(r => r.mode === "sold" || r.mode === "split")) && (
                <Link href="/admin/deliveries">
                  <button style={{ ...btnGray, padding: "9px 18px" }}>📋 納品書一覧へ</button>
                </Link>
              )}
              {(results.some(r => r.mode === "sold" || r.mode === "split")) && (
                <Link href="/admin/invoices">
                  <button style={{ ...btnPurple, padding: "9px 18px" }}>🧾 請求書一覧へ</button>
                </Link>
              )}
              {results.some(r => r.mode === "prepared" && r.inStockCount > 0) && (
                <Link href="/admin/shipping">
                  <button style={{ ...btnBlue, padding: "9px 18px" }}>🚚 出荷準備へ</button>
                </Link>
              )}
              {results.some(r => r.poolAdded.length > 0) && (
                <Link href="/admin/purchase-orders/pool">
                  <button style={{ ...btnOrange, padding: "9px 18px" }}>📦 発注プールへ</button>
                </Link>
              )}
              <button
                onClick={() => { setShowResult(false); setResults([]) }}
                style={{ ...btnGray, marginLeft: "auto", padding: "9px 18px" }}>
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ─── スタイル ─────────────────────────────────────────────
const thStyle: React.CSSProperties = {
  textAlign: "left", padding: "4px 6px",
  fontSize: 11, color: "#9ca3af", fontWeight: 600,
}
const btnGray: React.CSSProperties = {
  padding: "7px 14px", borderRadius: 8, border: "1px solid #d1d5db",
  background: "#fff", fontSize: 12, color: "#374151", cursor: "pointer", fontWeight: 600,
}
const btnBlue: React.CSSProperties = {
  padding: "7px 14px", borderRadius: 8, border: "1px solid #93c5fd",
  background: "#eff6ff", fontSize: 12, color: "#1e40af", cursor: "pointer", fontWeight: 700,
}
const btnOrange: React.CSSProperties = {
  padding: "7px 14px", borderRadius: 8, border: "1px solid #fdba74",
  background: "#fff7ed", fontSize: 12, color: "#9a3412", cursor: "pointer", fontWeight: 700,
}
const btnPurple: React.CSSProperties = {
  padding: "7px 14px", borderRadius: 8, border: "1px solid #d8b4fe",
  background: "#faf5ff", fontSize: 12, color: "#7c3aed", cursor: "pointer", fontWeight: 700,
}
