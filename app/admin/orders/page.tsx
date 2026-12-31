"use client"

import { Suspense, useEffect, useMemo, useState } from "react"
import { logOp } from "@/lib/op-log"
import { splitOrderItems } from "@/lib/order-split"
import ClinicSelect from "@/app/components/ClinicSelect"
import { withStockFlag } from "@/lib/stock-managed"
import { cancelPoLineReceipt, receivePoLine, receiveWithoutPo } from "@/lib/po-receipt"
import { romajiAlt } from "@/lib/romaji"
import { useSearchParams } from "next/navigation"
import { useFromQuery } from "@/lib/back-to"
import { supabase, fetchAll, fetchAllData } from "@/lib/supabase"
import Link from "next/link"
import { fmtYen, parseDbDate } from "@/lib/invoice"
import { GroupViewTabs, useGroupView, type GroupableRow } from "@/app/components/GroupViewTabs"
import ManagedBadge from "@/app/components/ManagedBadge"
import InlineNumber from "@/app/admin/_components/InlineNumber"
import { bulkUpsertClinicPrices } from "@/lib/pricing"
import { toCSV, downloadCSV } from "@/lib/csv"
import { rememberDefaultSupplier } from "@/lib/po-pool"
import { remainingNeed, releaseOrderStock } from "@/lib/order-stock"
import { planPoDetach, describePoDetach, applyPoDetach } from "@/lib/po-detach"
import { poolFromOrders, addItemsToPool, removeFromUnassignedPool, forceAddOrderItemToPool, type PoolItem } from "@/lib/po-pool"
import { sortByInputOrder } from "@/lib/order-item-sort"

export default function AdminOrdersPageWrapper() {
  return (
    <Suspense fallback={<p className="text-gray-400 text-center py-12">読み込み中…</p>}>
      <AdminOrdersPage />
    </Suspense>
  )
}

type Order = { id: string; clinic_id: string; status: string; created_at: string; total_price: number; delivery_number: string | null; invoice_id: string | null; source?: string | null; note?: string | null }
type OrderItem = { id: string; order_id: string; product_id: string | null; product_name: string | null; quantity: number; price: number; delivered_quantity?: number | null; note?: string | null; lot_number?: string | null; stock_deducted?: number | null; purchase_order_item_id?: string | null }
type Clinic = { id: string; name: string; corporate_name?: string | null; badge_label?: string | null }
type Product = { id: string; name: string; stock: number | null; stock_managed?: boolean | null; cost: number | null; price: number | null; manufacturer?: string | null; product_code?: string | null; location?: string | null }
type POItem = { purchase_order_id: string; product_id: string | null; quantity: number; received_quantity: number | null; note?: string | null; source_order_item_id?: string | null }
type POHead = { id: string; status: string }

const STATUSES = ["注文受付", "確認中", "準備中", "納品済み", "キャンセル"] as const
const STATUS_COLORS: Record<string, { bg: string; color: string }> = {
  "注文受付": { bg: "#fef3c7", color: "#92400e" },
  "確認中": { bg: "#dbeafe", color: "#1e40af" },
  "準備中": { bg: "#e0e7ff", color: "#3730a3" },
  "納品済み": { bg: "#dcfce7", color: "#15803d" },
  "キャンセル": { bg: "#f3f4f6", color: "#6b7280" },
}

type ViewMode = "flat" | "byClinic"

// 医院名の末尾が「個人分」「個人」のものは、名前から外してバッジで見せる（注文管理の画面の表示だけ）。
// 同じ医院の「個人分」が、名前の途中の省略(…)で本体と同じに見えてしまうのを防ぐ。納品書・請求書の名前や医院データは変えない。
function splitIndividual(name: string): { base: string; individual: boolean } {
  const m = String(name || "").match(/^(.*?)[s　・-]*(個人分|個人)s*$/)
  return m && m[1].trim() ? { base: m[1].trim(), individual: true } : { base: name, individual: false }
}
// badge: 医院マスターで設定した「バッジの文字」。あればそれを、無ければ末尾が「個人分」の場合だけ自動で「個人分」を出す。
function ClinicName({ name, badge, fallback }: { name?: string | null; badge?: string | null; fallback: string }) {
  const { base, individual } = splitIndividual(name || fallback)
  const custom = (badge || "").trim()
  const text = custom || (individual ? "個人分" : "")
  return (
    <span className="flex items-center gap-1 min-w-0">
      <span className="truncate">{base}</span>
      {text && (
        <span className="shrink-0 text-[11px] font-bold px-1.5 py-0.5 rounded" style={{ background: "#ede9fe", color: "#6d28d9", border: "1px solid #c4b5fd" }}>{custom ? text : `👤 ${text}`}</span>
      )}
    </span>
  )
}

function AdminOrdersPage() {
  const fromQ = useFromQuery()
  const sp = useSearchParams()
  // デフォルトは「すべて」表示（過去含む）。URLパラメータで filter 切替可能
  const initialStatus = sp.get("status") === "delivered" ? "delivered" : sp.get("status") === "undelivered" ? "undelivered" : "all"
  const [orders, setOrders] = useState<Order[]>([])
  // 注文日（一覧の「日時」）の編集。日時を押すと、その場で日付を直せる。保存しても、画面は読み込み直さない
  const [orderDateEdit, setOrderDateEdit] = useState<{ id: string; value: string } | null>(null)
  const [orderDateSaving, setOrderDateSaving] = useState(false)
  async function saveOrderDate(o: Order) {
    if (!orderDateEdit || orderDateEdit.id !== o.id || !orderDateEdit.value) return
    if (o.invoice_id && !confirm("この注文は、請求書に入っています。\n日付を変えると、請求の期間に影響することがあります。変更しますか？")) return
    setOrderDateSaving(true)
    const iso = `${orderDateEdit.value}T12:00:00+09:00`
    const { error } = await supabase.from("orders").update({ created_at: iso }).eq("id", o.id)
    setOrderDateSaving(false)
    if (error) { alert("日付の変更に失敗しました: " + error.message); return }
    setOrders(prev => prev.map(x => x.id === o.id ? { ...x, created_at: iso } : x))
    setOrderDateEdit(null)
  }
  function renderOrderDate(o: Order) {
    if (orderDateEdit?.id === o.id) {
      return (
        <span className="inline-flex items-center gap-1">
          <input type="date" value={orderDateEdit.value} onChange={e => setOrderDateEdit({ id: o.id, value: e.target.value })}
            onKeyDown={e => { if (e.key === "Enter") saveOrderDate(o); if (e.key === "Escape") setOrderDateEdit(null) }}
            onClick={e => e.stopPropagation()}
            className="px-1 py-0.5 border border-gray-300 rounded text-[11px]" autoFocus />
          <button disabled={orderDateSaving} onClick={e => { e.stopPropagation(); saveOrderDate(o) }} className="text-[11px] px-1.5 py-0.5 rounded bg-blue-600 text-white font-bold disabled:opacity-50">保存</button>
          <button onClick={e => { e.stopPropagation(); setOrderDateEdit(null) }} className="text-[11px] px-1.5 py-0.5 rounded border border-gray-300 text-gray-600">×</button>
        </span>
      )
    }
    return (
      <button onClick={e => { e.stopPropagation(); setOrderDateEdit({ id: o.id, value: new Date(parseDbDate(o.created_at).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10) }) }}
        className="hover:bg-blue-100 rounded px-1 underline decoration-dotted underline-offset-2 text-left" title="押すと、注文日を直せます">
        {parseDbDate(o.created_at).toLocaleString("ja-JP", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}
      </button>
    )
  }
  const [orderItems, setOrderItems] = useState<OrderItem[]>([])
  const [clinics, setClinics] = useState<Clinic[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [poHeads, setPoHeads] = useState<POHead[]>([])
  const [poItems, setPoItems] = useState<POItem[]>([])
  const [loading, setLoading] = useState(true)
  const [view, setView] = useState<ViewMode>("byClinic")
  const [mobileLimit, setMobileLimit] = useState(30)   // スマホのカード表示件数（「もっと見る」で増やす）
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<"undelivered" | "delivered" | "all" | string>(initialStatus)
  const [clinicFilter, setClinicFilter] = useState("all")
  const [bizStateFilter, setBizStateFilter] = useState<"all" | BizState>("all")
  const [gapOnly, setGapOnly] = useState(false)   // 手配にズレがある注文だけ
  const [openOrderIds, setOpenOrderIds] = useState<Set<string>>(new Set())
  const [openClinicIds, setOpenClinicIds] = useState<Set<string>>(new Set())
  const [selectedOrderIds, setSelectedOrderIds] = useState<Set<string>>(new Set())
  const [groupView, setGroupView] = useGroupView()

  useEffect(() => { fetchData() }, [])

  // silent=true の場合、全画面「読み込み中」に切り替えない（一覧のスクロール位置を保ったまま裏で再取得する）
  async function fetchData(opts?: { silent?: boolean }) {
    if (!opts?.silent) setLoading(true)
    const [o, i, c, pData, ph, pi] = await Promise.all([
      fetchAllData("orders", "*", (q: any) => q.order("created_at", { ascending: false })),
      // .limit(50000) を付けてもサーバー側の上限で1000件に切られる（注文明細は1000件超）ため、全件ページング取得する
      fetchAllData("order_items", "*"),
      supabase.from("clinics").select("id,name,corporate_name,badge_label").limit(50000).then(async (r: any) => r.error ? await supabase.from("clinics").select("id,name,corporate_name").limit(50000) : r),
      // products は1万件超あるため .limit() だけでは1000件上限に引っかかる → fetchAll でページング取得
      fetchAll("products", "id,name,product_code,stock,stock_managed,cost,price,manufacturer,location"),
      // 業務状態判定用: 「未入荷の発注」を検出するため
      fetchAllData("purchase_orders", "id,status"),
      fetchAllData("purchase_order_items", "id,purchase_order_id,product_id,quantity,received_quantity,note,source_order_item_id"),
    ])
    const orders = (o.data as Order[]) || []
    setOrders(orders)
    setOrderItems(sortByInputOrder((i.data as OrderItem[]) || []))
    setClinics((c.data as Clinic[]) || [])
    setProducts(withStockFlag(pData as Product[]))   // 「在庫管理しない」商品は、在庫が足りているものとして扱う
    setPoHeads((ph.data as POHead[]) || [])
    setPoItems((pi.data as POItem[]) || [])
    if (!opts?.silent) {
      // 未納品の注文は商品明細をデフォルトで展開（裏での再取得時は開閉状態を維持する）
      setOpenOrderIds(new Set(orders.filter(o => !["納品済み", "納品済", "キャンセル", "取消"].includes(o.status)).map(o => o.id)))
      setLoading(false)
    }
  }

  const clinicById = useMemo(() => new Map(clinics.map((c) => [c.id, c])), [clinics])
  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const itemsByOrder = useMemo(() => {
    const m = new Map<string, OrderItem[]>()
    orderItems.forEach((it) => {
      if (!m.has(it.order_id)) m.set(it.order_id, [])
      m.get(it.order_id)!.push(it)
    })
    return m
  }, [orderItems])
  const norm = (v: string) => String(v || "").toLowerCase().normalize("NFKC")

  // 在庫の「早い者勝ち」判定: 同じ商品を複数の未処理注文が欲しがっている場合、
  // 在庫が1個しかなければ最初の注文だけが「在庫あり」になるようにする
  // （そうしないと、在庫1個を複数注文が同時に「在庫あり」と誤判定してしまう）
  const itemAvailability = useMemo(() => {
    const map = new Map<string, boolean>()  // order_item.id → 在庫確保できるか
    const activeOrders = orders
      .filter(o => !["納品済み", "納品済", "キャンセル", "取消"].includes(o.status))
      .slice()
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
    const usedByProduct = new Map<string, number>()
    for (const o of activeOrders) {
      const items = itemsByOrder.get(o.id) || []
      for (const it of items) {
        if (!it.product_id) continue
        const stock = Number(productById.get(it.product_id)?.stock || 0)
        const usedSoFar = usedByProduct.get(it.product_id) || 0
        const qty = remainingNeed(it)   // 受注処理で、すでに在庫から引いた分は、除く
        const usedAfter = usedSoFar + qty
        usedByProduct.set(it.product_id, usedAfter)
        map.set(it.id, usedAfter <= stock)
      }
    }
    return map
  }, [orders, itemsByOrder, productById])

  // 各注文の在庫充足判定
  // ─── 一覧で、数量・単価を直す ───
  // 数量を直せるのは、在庫・発注書・入荷に、まだ影響していない行だけ。それ以外は「編」の画面で直す（在庫と発注書も合わせて直すため）
  function canEditQty(o: Order, it: OrderItem) {
    if (o.invoice_id || !["注文受付", "確認中"].includes(o.status)) return false   // 受注処理が済んだ注文は、在庫の確保し直しが要るので、ここでは直さない
    if (Number(it.delivered_quantity || 0) > 0 || Number(it.stock_deducted || 0) > 0 || it.purchase_order_item_id) return false
    const tag = `明細${it.id.slice(0, 8)}`
    return !poItems.some(p => p.source_order_item_id === it.id || (p.note || "").includes(tag))
  }
  // 単価は、請求書に入る前なら直せる（在庫と発注書には影響しない）
  const canEditPrice = (o: Order) => !o.invoice_id && !["キャンセル", "取消"].includes(o.status)

  async function saveLine(o: Order, it: OrderItem, patch: { quantity?: number; price?: number }): Promise<boolean> {
    // 画面を開いたあとに、ほかで請求・納品された注文は、直さない
    const { data: now, error: ne } = await supabase.from("orders").select("status,invoice_id").eq("id", o.id).single()
    if (ne || !now || now.invoice_id || (patch.quantity !== undefined && now.status !== o.status)) {
      alert("この注文は、ほかで状態が変わりました。読み込み直します。")
      await fetchData({ silent: true })
      return false
    }
    const { error } = await supabase.from("order_items").update(patch).eq("id", it.id)
    if (error) { alert("保存できませんでした: " + error.message); return false }
    const { data: all, error: ae } = await supabase.from("order_items").select("quantity,price").eq("order_id", o.id)
    const total = (all || []).reduce((sum, x) => sum + Number(x.price || 0) * Number(x.quantity || 0), 0)
    const { error: oe } = ae ? { error: ae } : await supabase.from("orders").update({ total_price: total }).eq("id", o.id)
    if (oe) alert("明細は保存しましたが、合計を直せませんでした。「編」の画面で保存し直してください: " + oe.message)
    if (patch.price !== undefined) await bulkUpsertClinicPrices(o.clinic_id, [{ product_id: it.product_id, price: patch.price }])
    await logOp("注文の数量・単価を一覧で変更", { entity: "order", id: o.id, detail: { item: it.product_name, before: { qty: it.quantity, price: it.price }, after: patch } })
    setOrderItems(prev => prev.map(x => x.id === it.id ? { ...x, ...patch } : x))
    if (!oe) setOrders(prev => prev.map(x => x.id === o.id ? { ...x, total_price: total } : x))
    return true
  }

  function stockState(orderId: string): { ok: number; short: number; total: number; shortItems: OrderItem[] } {
    const items = itemsByOrder.get(orderId) || []
    let ok = 0, short = 0
    const shortItems: OrderItem[] = []
    items.forEach(it => {
      const available = it.product_id ? (itemAvailability.get(it.id) ?? false) : false
      if (available) ok++
      else { short++; shortItems.push(it) }
    })
    return { ok, short, total: items.length, shortItems }
  }

  // 「発注済み」「部分入荷」状態の PO で、まだ入荷待ちの商品ID集合
  // → 在庫不足注文がこの商品を含むなら「入荷待ち」、含まないなら「要発注」
  const orderedAwaitingReceipt = useMemo(() => {
    const activePOIds = new Set(poHeads.filter(p => p.status === "発注済" || p.status === "部分入荷").map(p => p.id))
    const ids = new Set<string>()
    poItems.forEach(it => {
      if (!it.product_id) return
      if (!activePOIds.has(it.purchase_order_id)) return
      const remaining = Number(it.quantity || 0) - Number(it.received_quantity || 0)
      if (remaining > 0) ids.add(it.product_id)
    })
    return ids
  }, [poHeads, poItems])

  // 商品マスタに紐付いていない「手入力商品」（product_id が無い）は上の product_id 集合では
  // 追跡できないため、発注プール登録時に note へ記録される情報から発注元を逆引きして追跡する。
  // note には「明細xxxxxxxx」(order_item_id 先頭8桁) が入っていれば明細単位で厳密に判定でき、
  // 古い発注（この対応より前に作られたもの）は「注文xxxxxxxx」(order_id 先頭8桁) しか無いため
  // 注文単位（同じ注文の手入力商品なら一律）でフォールバック判定する
  const orderedAwaitingReceiptByItemId = useMemo(() => {
    const activePOIds = new Set(poHeads.filter(p => p.status === "発注済" || p.status === "部分入荷").map(p => p.id))
    const ids = new Set<string>()
    poItems.forEach(it => {
      if (it.product_id) return
      if (!activePOIds.has(it.purchase_order_id)) return
      const remaining = Number(it.quantity || 0) - Number(it.received_quantity || 0)
      if (remaining <= 0) return
      const m = String(it.note || "").match(/明細([0-9a-f]{8})/i)
      if (m) ids.add(m[1])
    })
    return ids
  }, [poHeads, poItems])

  const orderedAwaitingReceiptByOrderId = useMemo(() => {
    const activePOIds = new Set(poHeads.filter(p => p.status === "発注済" || p.status === "部分入荷").map(p => p.id))
    const ids = new Set<string>()
    poItems.forEach(it => {
      if (it.product_id) return
      if (!activePOIds.has(it.purchase_order_id)) return
      const remaining = Number(it.quantity || 0) - Number(it.received_quantity || 0)
      if (remaining <= 0) return
      // 明細IDが note に無い＝この対応より前に作られた古い発注書のみ、注文単位でフォールバック
      if (/明細[0-9a-f]{8}/i.test(String(it.note || ""))) return
      const m = String(it.note || "").match(/注文\s+([0-9a-f]{8})/i)
      if (m) ids.add(m[1])
    })
    return ids
  }, [poHeads, poItems])

  // 「在庫を使わずに発注した」明細（強制発注など）の発注数。注文明細IDの先頭8桁 → 発注数（取消した発注書は除く）。
  // 発注書の備考に「明細xxxxxxxx」の目印が入っていることを利用する（発注プールへの追加時に必ず付く）。
  const orderedQtyByItemPrefix = useMemo(() => {
    const live = new Set(poHeads.filter(p => p.status !== "取消").map(p => p.id))
    const m = new Map<string, number>()
    poItems.forEach(it => {
      if (!live.has(it.purchase_order_id)) return
      const key = (it.source_order_item_id ? String(it.source_order_item_id).slice(0, 8) : (String(it.note || "").match(/明細([0-9a-f]{8})/i)?.[1] || "")).toLowerCase()
      if (key) m.set(key, (m.get(key) || 0) + Number(it.quantity || 0))
    })
    return m
  }, [poHeads, poItems])

  // 発注書の入荷（在庫に加算される入荷）で受け取り済みの数。注文明細IDの先頭8桁 → 入荷数。
  const receivedQtyByItemPrefix = useMemo(() => {
    const live = new Set(poHeads.filter(p => p.status !== "取消").map(p => p.id))
    const m = new Map<string, number>()
    poItems.forEach(it => {
      if (!live.has(it.purchase_order_id)) return
      const key = (it.source_order_item_id ? String(it.source_order_item_id).slice(0, 8) : (String(it.note || "").match(/明細([0-9a-f]{8})/i)?.[1] || "")).toLowerCase()
      if (key) m.set(key, (m.get(key) || 0) + Number(it.received_quantity || 0))
    })
    return m
  }, [poHeads, poItems])

  // この明細で、入荷（直送）として受け取る数。
  // 在庫が足りない行 … 不足数。
  // 在庫が足りていても、在庫を使わず発注した行（強制発注など）… その発注数。それ以外は 0（入荷の対象外）。
  function receiveNeedFor(it: OrderItem, stock: number): number {
    const qty = Number(it.quantity || 0)
    const ordered = orderedQtyByItemPrefix.get(it.id.slice(0, 8).toLowerCase()) || 0
    // 発注書がある明細は、現在の在庫数に関係なく「発注した数」。発注書が無い明細は、在庫が足りない分
    return ordered > 0 ? ordered : Math.max(0, remainingNeed(it) - Math.max(0, stock))
  }
  // 入荷済みの数: 発注書の入荷数（在庫に加算した分）と、以前の「直送」で記録した数の、大きいほう
  function receivedOf(it: OrderItem): number {
    return Math.max(receivedQtyByItemPrefix.get(it.id.slice(0, 8).toLowerCase()) || 0, Number(it.delivered_quantity || 0))
  }

  // 1行ごとの「注文・発注・入荷・在庫」の数と、手配のズレ（赤い印）。
  // ズレ: 過剰発注（発注が注文数を超える）／手配不足（在庫＋入荷待ちの合計が注文数に届かない）
  function flowOf(it: OrderItem, orderStatus: string) {
    const qty = Number(it.quantity || 0)
    const pre = it.id.slice(0, 8).toLowerCase()
    const ordered = orderedQtyByItemPrefix.get(pre) || 0
    const received = receivedQtyByItemPrefix.get(pre) || 0
    const stock = it.product_id ? Number(productById.get(it.product_id)?.stock || 0) : 0
    const flags: string[] = []
    const done = ["納品済み", "納品済", "キャンセル", "取消"].includes(orderStatus)
    if (!done) {
      // 発注書に入っている行は、注文数と発注数が、1個でも違えば印を出す（発注0＝在庫から出荷する行は、対象外）
      if (ordered > 0 && ordered !== qty) flags.push(ordered > qty ? `発注が多い（注文${qty}・発注${ordered}）` : `発注が少ない（注文${qty}・発注${ordered}）`)
      // この行の分が、発注書で、注文数以上に手配されていれば（入荷済みを含む）、手配は済んでいる
      const need = remainingNeed(it)
      const covered = ordered >= qty || stock + Math.max(0, ordered - received) >= need
        || (it.product_id ? orderedAwaitingReceipt.has(it.product_id) : (orderedAwaitingReceiptByItemId.has(pre)))
      if (!covered && productById.get(it.product_id || "")?.stock_managed !== false && stock < need) flags.push("手配不足（在庫と入荷待ちで足りません）")
    }
    return { qty, ordered, received, stock, flags }
  }
  function orderHasGap(orderId: string): boolean {
    const o = orders.find(x => x.id === orderId)
    if (!o) return false
    return (itemsByOrder.get(orderId) || []).some(it => flowOf(it, o.status).flags.length > 0)
  }
  // この商品が、いまどの工程にあるか（次に開く画面へのリンク付き）
  function placeOf(it: OrderItem, o: Order): { label: string; href?: string; color: string } | null {
    if (["キャンセル", "取消"].includes(o.status)) return null
    if (["納品済み", "納品済"].includes(o.status)) return { label: "納品書を作成済み", href: "/admin/deliveries", color: "bg-emerald-50 text-emerald-700 border-emerald-200" }
    const managed = productById.get(it.product_id || "")?.stock_managed !== false
    const stock = it.product_id ? Number(productById.get(it.product_id)?.stock || 0) : 0
    if (it.product_id && managed && stock >= remainingNeed(it)) return { label: "在庫あり → 納品書を作る", href: `/admin/delivery-easy?clinic=${o.clinic_id}`, color: "bg-blue-600 text-white border-blue-600" }
    const tag = `明細${it.id.slice(0, 8)}`
    const statuses = poItems.filter(p => p.source_order_item_id === it.id || (p.note || "").includes(tag)).map(p => poHeads.find(h => h.id === p.purchase_order_id)?.status || "")
    if (statuses.some(x => x === "発注済" || x === "部分入荷")) return { label: "入荷待ち → 入荷処理", href: "/admin/receiving-from-po", color: "bg-amber-100 text-amber-800 border-amber-300" }
    if (statuses.some(x => x === "下書き" || x === "未送付")) return { label: "発注プール → 発注確定", href: "/admin/purchase-orders/pool", color: "bg-orange-100 text-orange-800 border-orange-300" }
    if (!it.product_id || !managed) return null   // 手入力の行・在庫管理しない商品は、在庫では判断できない
    return { label: "在庫不足・未発注", color: "bg-red-50 text-red-700 border-red-200" }
  }
  function flowTag(it: OrderItem, o: Order) {
    const f = flowOf(it, o.status)
    const place = placeOf(it, o)
    const badge = place && <span className={"inline-block mr-1 px-1.5 py-0.5 rounded border text-[11px] font-bold " + place.color}>{place.label}</span>
    return (
      <div className="text-[10px] text-gray-400 leading-tight mt-0.5">
        {place?.href ? <Link href={place.href} onClick={e => e.stopPropagation()}>{badge}</Link> : badge}
        注文{f.qty}・発注{f.ordered}・入荷{f.received}・在庫{f.stock}
        {f.flags.map(x => <span key={x} className="ml-1 text-red-600 font-bold">⚠{x}</span>)}
      </div>
    )
  }

  // 業務状態（一目で「次にやること」が分かるバッジ用）
  // delivered  : 納品済み（完了）
  // cancelled  : キャンセル
  // ready      : 全在庫足りてる → 出荷準備すれば即納品可
  // waiting    : 不足分すべてが発注済み・入荷待ち
  // partial    : 不足分の一部だけ発注済み（残りは未発注）
  // need_po    : 不足分すべて未発注 → 発注書作る必要
  type BizState = "delivered" | "cancelled" | "ready" | "waiting" | "partial" | "need_po"
  function businessState(orderId: string): BizState {
    const order = orders.find(o => o.id === orderId)
    if (!order) return "ready"
    if (["納品済み", "納品済"].includes(order.status)) return "delivered"
    if (["キャンセル", "取消"].includes(order.status)) return "cancelled"

    const items = itemsByOrder.get(orderId) || []
    if (items.length === 0) return "ready"

    const orderIdPrefix = orderId.slice(0, 8)
    let shortCount = 0, awaitingCount = 0
    for (const it of items) {
      const stock = it.product_id ? Number(productById.get(it.product_id)?.stock || 0) : 0
      if (stock < remainingNeed(it)) {
        shortCount++
        if (it.product_id) {
          if (orderedAwaitingReceipt.has(it.product_id)) awaitingCount++
        } else if (orderedAwaitingReceiptByItemId.has(it.id.slice(0, 8)) || orderedAwaitingReceiptByOrderId.has(orderIdPrefix)) {
          awaitingCount++
        }
      }
    }
    if (shortCount === 0) return "ready"
    if (awaitingCount === shortCount) return "waiting"
    if (awaitingCount > 0) return "partial"
    return "need_po"
  }

  // バッジ表示用
  const BIZ_BADGES: Record<BizState, { icon: string; label: string; bg: string; color: string; border: string }> = {
    delivered: { icon: "✅", label: "納品済",     bg: "#dcfce7", color: "#15803d", border: "#86efac" },
    cancelled: { icon: "✕",  label: "取消",       bg: "#f3f4f6", color: "#6b7280", border: "#d1d5db" },
    ready:     { icon: "🚚", label: "出荷待ち",   bg: "#dbeafe", color: "#1e40af", border: "#93c5fd" },
    waiting:   { icon: "⏳", label: "入荷待ち",   bg: "#fef3c7", color: "#92400e", border: "#fde68a" },
    partial:   { icon: "🟠", label: "一部要発注", bg: "#fed7aa", color: "#9a3412", border: "#fdba74" },
    need_po:   { icon: "📦", label: "要発注",     bg: "#fee2e2", color: "#b91c1c", border: "#fca5a5" },
  }
  function BizBadge({ state }: { state: BizState }) {
    const s = BIZ_BADGES[state]
    return (
      <span className="text-[11px] font-bold px-1.5 py-0.5 rounded inline-flex items-center gap-1 whitespace-nowrap"
        style={{ background: s.bg, color: s.color, border: `1px solid ${s.border}` }}>
        <span>{s.icon}</span><span>{s.label}</span>
      </span>
    )
  }

  // 注文経路バッジ（コンパクト版: アイコン+短い文字）
  function ClinicEditBadge() {
    return (
      <span className="text-[11px] font-bold px-1.5 py-0.5 rounded inline-flex items-center gap-0.5 whitespace-nowrap ml-1"
        style={{ background: "#fee2e2", color: "#991b1b", border: "1px solid #fca5a5" }}
        title="医院側が注文内容を修正しました">
        ✏️ 修正あり
      </span>
    )
  }

  function SourceBadge({ source }: { source: string | null | undefined }) {
    const isAdmin = source === "admin"
    return isAdmin ? (
      <span className="text-[11px] px-1 py-0.5 rounded inline-flex items-center whitespace-nowrap"
        style={{ background: "#fef3c7", color: "#92400e" }}
        title="LINE/電話/口頭で受けた注文を事務入力">
        📞 事務
      </span>
    ) : (
      <span className="text-[11px] px-1 py-0.5 rounded inline-flex items-center whitespace-nowrap"
        style={{ background: "#dbeafe", color: "#1e40af" }}
        title="医院側のシステムから直接注文">
        🏥 Web
      </span>
    )
  }

  // 業務状態 + 不足品数を1つのバッジで表示（在庫列を消すため）
  function BizBadgeWithCount({ state, shortCount }: { state: BizState; shortCount: number }) {
    const s = BIZ_BADGES[state]
    const showCount = (state === "need_po" || state === "partial" || state === "waiting") && shortCount > 0
    return (
      <span className="text-[11px] font-bold px-1.5 py-0.5 rounded inline-flex items-center gap-0.5 whitespace-nowrap"
        style={{ background: s.bg, color: s.color, border: `1px solid ${s.border}` }}>
        <span>{s.icon}</span>
        <span>{s.label}</span>
        {showCount && <span className="ml-0.5 opacity-70">{shortCount}品</span>}
      </span>
    )
  }

  // 注文削除（明細・関連レコードも消す）
  async function deleteOrder(orderId: string, deliveryNumber: string | null) {
    const order = orders.find(o => o.id === orderId)
    const isDelivered = order && ["納品済み", "納品済"].includes(order.status)
    const msg = isDelivered
      ? `⚠️ 「納品済み」の注文 ${deliveryNumber || orderId.slice(0, 8)} を削除します。\n\n業務記録（納品実績）が失われます。\n納品書・請求書とのリンクも切れる可能性があります。\n\n本当によろしいですか？`
      : `注文 ${deliveryNumber || orderId.slice(0, 8)} を削除します。\n明細も一緒に削除されます。\nよろしいですか？`
    // 結びついた発注書の行も、あわせて直す（下書きは消す／送信済みは消して「変更あり」の印／入荷が始まった行は、そのまま）
    const { data: delItems } = await supabase.from("order_items").select("id").eq("order_id", orderId)
    const poPlan = await planPoDetach((delItems || []).map(x => x.id as string))
    if (!confirm(msg + describePoDetach(poPlan))) return
    await releaseIfOpen([orderId], "注文を削除")
    await supabase.from("order_items").delete().eq("order_id", orderId)
    const { error } = await supabase.from("orders").delete().eq("id", orderId)
    if (!error) await logOp("注文を削除", { entity: "order", id: orderId, detail: { delivery_number: deliveryNumber } })
    if (error) { alert("削除失敗: " + error.message); return }
    const poNotes = await applyPoDetach(poPlan, "注文の削除")
    if (poNotes.length) alert("注文を削除しました。\n発注書について、確認してください:\n" + poNotes.join("\n"))
    fetchData({ silent: true })
  }

  // 仕入先未設定商品のフォールバック選択用 state
  const [fallbackPickerOrderIds, setFallbackPickerOrderIds] = useState<string[] | null>(null)
  const [fallbackProducts, setFallbackProducts] = useState<PoolItem[]>([])
  const [selectedFallbackKeys, setSelectedFallbackKeys] = useState<Set<string>>(new Set())
  const [allSuppliers, setAllSuppliers] = useState<{ id: string; name: string }[]>([])
  const [supplierSearch, setSupplierSearch] = useState("")

  function fallbackKey(p: PoolItem) { return `${p.source_order_id}:${p.product_id || p.product_name}` }

  const [receivingItemId, setReceivingItemId] = useState<string | null>(null)
  // 各明細行の「入荷数量」入力欄（デフォルトは不足数。ポップアップなしでその場入力）
  const [receiveQtyByItem, setReceiveQtyByItem] = useState<Record<string, string>>({})
  function receiveQtyFor(itemId: string, shortfall: number) {
    return receiveQtyByItem[itemId] ?? String(shortfall > 0 ? shortfall : 1)
  }

  const [forcingItemId, setForcingItemId] = useState<string | null>(null)
  // 既にこの画面で発注プールへ追加した明細（「プール追加」の自動追加で二重に積まないためのガード）
  const [forcedItemIds, setForcedItemIds] = useState<Set<string>>(new Set())
  // 在庫が足りていても、この商品だけ数量を指定して強制的に発注プールへ入れる
  async function forceOrderItem(itemId: string, productName: string, defaultQty: number) {
    const input = prompt(
      `「${productName}」を、在庫に関係なく、発注プールへ追加します。\n発注する数量を入力してください（注文数量: ${defaultQty}個）` +
        ((orderedQtyByItemPrefix.get(itemId.slice(0, 8).toLowerCase()) || 0) > 0
          ? `\n※この明細は、すでに ${orderedQtyByItemPrefix.get(itemId.slice(0, 8).toLowerCase())}個 発注書に入っています。入力した数量が、追加の発注になります。`
          : ""),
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
      alert(`✅ ${r.supplierName} の発注プールに ${r.added ?? qty}個 追加しました。${r.already ? `（すでに${r.already}個が発注書にあったので、合計${r.already + (r.added ?? 0)}個になります）` : ""}\nこの注文を後で「プール追加」しても、この明細は自動追加で重複しません。`)
    } finally {
      setForcingItemId(null)
    }
  }
  // 注文明細の入荷（直送）を、紐づく発注書の明細にも反映する。
  // 発注書の明細は note に「明細xxxxxxxx」（注文明細IDの先頭8桁）を持っているので、それで紐づける。
  // delta>0 … 入荷分を発注書の入荷数に加算 / delta<0 … 入荷の取消で減算。
  // 発注書の状態（発注済 / 部分入荷 / 入荷済）も入荷数から再判定する。
  async function syncPurchaseOrderReceipt(orderItemId: string, delta: number) {
    if (!delta) return
    const prefix = orderItemId.slice(0, 8).toLowerCase()
    const { data: lines, error } = await supabase.from("purchase_order_items")
      .select("id,purchase_order_id,quantity,received_quantity,note")
      .ilike("note", `%明細${prefix}%`)
    if (error || !lines || lines.length === 0) return
    const { data: heads } = await supabase.from("purchase_orders")
      .select("id,status").in("id", Array.from(new Set(lines.map(l => l.purchase_order_id))))
    const liveIds = new Set((heads || []).filter(h => h.status !== "取消").map(h => h.id))
    const targets = lines
      .filter(l => liveIds.has(l.purchase_order_id))
      .sort((a, b) => (delta > 0
        ? (Number(a.received_quantity || 0) - Number(a.quantity)) - (Number(b.received_quantity || 0) - Number(b.quantity))
        : Number(b.received_quantity || 0) - Number(a.received_quantity || 0)))
    let left = Math.abs(delta)
    const touched = new Set<string>()
    for (const l of targets) {
      if (left <= 0) break
      const cur = Number(l.received_quantity || 0)
      const room = delta > 0 ? Number(l.quantity) - cur : cur
      const step = Math.min(left, Math.max(0, room))
      if (step <= 0) continue
      const next = delta > 0 ? cur + step : cur - step
      const { error: ue } = await supabase.from("purchase_order_items").update({ received_quantity: next }).eq("id", l.id)
      if (ue) continue
      l.received_quantity = next
      left -= step
      touched.add(l.purchase_order_id)
    }
    for (const poId of touched) {
      const { data: re } = await supabase.from("purchase_order_items").select("quantity,received_quantity").eq("purchase_order_id", poId)
      if (!re || re.length === 0) continue
      const all = re.every(r => Number(r.received_quantity || 0) >= Number(r.quantity))
      const some = re.some(r => Number(r.received_quantity || 0) > 0)
      const status = all ? "入荷済" : some ? "部分入荷" : "発注済"
      const cur = heads?.find(h => h.id === poId)?.status
      if (cur !== status && cur !== "未送付") await supabase.from("purchase_orders").update({ status }).eq("id", poId)
    }
  }

  // 明細行から直接その場で入荷。
  // ★在庫数は増やさない（素通り扱い）: この入荷はこの注文向けに個別発注したものを
  //   受け取ってそのまま医院へ渡す運用のため、共有の在庫数に足すと「在庫あり」判定が
  //   実態とズレて、他の注文が誤って発注不要と判定されてしまう。履歴だけ残す。
  // productId が null の場合（商品コードなし・商品マスタ未登録の手入力商品）は、
  // 商品マスタに新規登録してから入荷記録を残す
  async function quickReceiveItem(itemId: string, productId: string | null, productName: string, remaining: number) {
    const rawQty = Number(receiveQtyFor(itemId, remaining))
    if (!rawQty || rawQty <= 0) { alert("正しい数量を入力してください"); return }
    // 残数を超える入力は残数に丸める（入荷済み数の記録が発注数を超えてしまわないように）
    const qty = remaining > 0 ? Math.min(rawQty, remaining) : rawQty
    setReceivingItemId(itemId)
    try {
      let pid = productId
      if (!pid) {
        const { data: newProd, error: cpe } = await supabase.from("products")
          .insert({ name: productName, stock: 0, active: true })
          .select("id").single()
        if (cpe || !newProd) { alert("商品マスタへの新規登録に失敗: " + (cpe?.message || "")); return }
        pid = newProd.id
        await supabase.from("order_items").update({ product_id: pid }).eq("id", itemId)
      }
      const rr = await receiveToStock(itemId, pid as string, productName, qty)
      if (!rr.ok) { alert("入荷に失敗しました: " + (rr.error || "")); return }
      alert(`✅ ${qty}個を入荷しました（在庫に加算しました）`)
      await fetchData({ silent: true })
    } finally {
      setReceivingItemId(null)
    }
  }

  // 入荷を、在庫に加算して記録する（「発注書から入荷」と同じ扱い）。発注書の明細があれば、その入荷数も増やす。無ければ、発注書なしの入荷として記録する
  async function receiveToStock(itemId: string, productId: string, productName: string, qty: number): Promise<{ ok: boolean; error?: string }> {
    const prefix = itemId.slice(0, 8).toLowerCase()
    const { data: lines } = await supabase.from("purchase_order_items").select("id,purchase_order_id,quantity,received_quantity").ilike("note", `%明細${prefix}%`)
    const { data: heads } = await supabase.from("purchase_orders").select("id,status").in("id", Array.from(new Set((lines || []).map(l => l.purchase_order_id))))
    const live = new Set((heads || []).filter(h => h.status !== "取消").map(h => h.id))
    let left = qty
    for (const l of (lines || []).filter(l => live.has(l.purchase_order_id) && Number(l.quantity) - Number(l.received_quantity || 0) > 0)) {
      if (left <= 0) break
      const step = Math.min(left, Number(l.quantity) - Number(l.received_quantity || 0))
      const r = await receivePoLine(l.id, step)
      if (!r.ok) return r
      left -= step
    }
    if (left > 0) return await receiveWithoutPo(productId, left, `注文管理から入荷（${productName}）`)
    return { ok: true }
  }

  // 発注書の入荷（在庫に入った分）を取り消す。この注文明細に紐づく発注書の明細のうち、入荷済みの分を戻す
  async function cancelPoReceiptForItem(it: OrderItem) {
    const prefix = it.id.slice(0, 8).toLowerCase()
    const viaStock = Math.max(0, (receivedQtyByItemPrefix.get(prefix) || 0) - Number(it.delivered_quantity || 0))
    if (viaStock <= 0) return
    if (!confirm(`発注書の入荷 ${viaStock}個 を取り消しますか？\n\n${it.product_name || ""}\n在庫が ${viaStock} 減り、発注書の入荷数も戻ります。`)) return
    setReceivingItemId(it.id)
    try {
      const { data: lines } = await supabase.from("purchase_order_items").select("id,purchase_order_id,received_quantity").ilike("note", `%明細${prefix}%`)
      const { data: heads } = await supabase.from("purchase_orders").select("id,status").in("id", Array.from(new Set((lines || []).map(l => l.purchase_order_id))))
      const live = new Set((heads || []).filter(h => h.status !== "取消").map(h => h.id))
      let left = viaStock
      for (const l of (lines || []).filter(l => live.has(l.purchase_order_id) && Number(l.received_quantity || 0) > 0).sort((a, b) => Number(b.received_quantity || 0) - Number(a.received_quantity || 0))) {
        if (left <= 0) break
        const r = await cancelPoLineReceipt(l.id, Math.min(left, Number(l.received_quantity || 0)))
        if (!r.ok) { alert(r.error || "取消に失敗しました"); break }
        left -= r.cancelled || 0
      }
      await fetchData({ silent: true })
    } finally {
      setReceivingItemId(null)
    }
  }

  // 押し間違いで入荷済みにしてしまった場合に戻す（在庫を増やしていないため元に戻すだけでよい。
  // stock_receipts の記録は履歴として残す）
  async function undoReceiveItem(itemId: string) {
    const cur = orderItems.find(oi => oi.id === itemId)
    if (cur && Number(cur.delivered_quantity || 0) <= 0) { await cancelPoReceiptForItem(cur); return }   // 在庫に加算した入荷は、在庫も戻す
    if (!confirm("入荷済みを取り消しますか？")) return
    setReceivingItemId(itemId)
    try {
      const prevDelivered = Number(orderItems.find(oi => oi.id === itemId)?.delivered_quantity || 0)
      const { error } = await supabase.from("order_items").update({ delivered_quantity: 0 }).eq("id", itemId)
      if (error) { alert("取消に失敗しました: " + error.message); return }
      await syncPurchaseOrderReceipt(itemId, -prevDelivered)
      await fetchData({ silent: true })
    } finally {
      setReceivingItemId(null)
    }
  }

  // チェックを付けた明細をまとめて入荷処理する
  const [receiveSelectedIds, setReceiveSelectedIds] = useState<Set<string>>(new Set())
  function toggleReceiveSelect(itemId: string) {
    setReceiveSelectedIds(prev => { const n = new Set(prev); if (n.has(itemId)) n.delete(itemId); else n.add(itemId); return n })
  }
  // 在庫のある商品だけにチェックを付けて、その商品だけ納品書を作る（残りは、今の注文に残る）
  const [shipSelectedIds, setShipSelectedIds] = useState<Set<string>>(new Set())
  const [shipBusy, setShipBusy] = useState(false)
  function toggleShipSelect(itemId: string) {
    setShipSelectedIds(prev => { const n = new Set(prev); if (n.has(itemId)) n.delete(itemId); else n.add(itemId); return n })
  }
  async function shipSelectedItems(orderId: string, itemIds: string[]) {
    if (itemIds.length === 0 || shipBusy) return
    if (!confirm(`選んだ ${itemIds.length}品 だけを、別の注文に分けて、納品書の作成画面へ進みます。

・残りの商品は、今の注文に、そのまま残ります。
・在庫は、納品書を確定したときに、減ります。

よろしいですか？`)) return
    setShipBusy(true)
    const r = await splitOrderItems(orderId, itemIds)
    setShipBusy(false)
    if (!r.ok || !r.orderId) { alert(r.error || "分割に失敗しました"); return }
    window.location.href = `/admin/shipping?orders=${r.orderId}`
  }
  async function bulkReceiveItems(targets: { id: string; productId: string | null; productName: string; qty: number; max: number }[]) {
    if (targets.length === 0) return
    if (!confirm(`選択した${targets.length}件をまとめて入荷しますか？`)) return
    setReceivingItemId("__bulk__")
    try {
      for (const t of targets) {
        // 残数を超える入力は残数に丸める（入荷済み数の記録が発注数を超えてしまわないように）
        const qty = t.max > 0 ? Math.min(t.qty, t.max) : t.qty
        if (!qty || qty <= 0) continue
        let pid = t.productId
        if (!pid) {
          const { data: newProd, error: cpe } = await supabase.from("products")
            .insert({ name: t.productName, stock: 0, active: true })
            .select("id").single()
          if (cpe || !newProd) continue
          pid = newProd.id
          await supabase.from("order_items").update({ product_id: pid }).eq("id", t.id)
        }
        const rr = await receiveToStock(t.id, pid as string, t.productName, qty)
        if (!rr.ok) { alert("入荷に失敗しました（" + t.productName + "）: " + (rr.error || "")); break }
      }
      setReceiveSelectedIds(prev => { const n = new Set(prev); targets.forEach(t => n.delete(t.id)); return n })
      await fetchData({ silent: true })
    } finally {
      setReceivingItemId(null)
    }
  }

  // 注文の不足分を「発注プール」に追加（仕入先別の下書き発注書）
  async function addToPool(orderIds: string[], fallbackSupplierId?: string) {
    if (orderIds.length === 0) return
    const r = await poolFromOrders(orderIds, fallbackSupplierId, forcedItemIds)
    if (!r.ok && r.errors.length > 0) {
      alert("一部失敗:\n" + r.errors.join("\n"))
    }

    // ケース1: 仕入先未設定商品があり、まだ fallback も指定されてない
    if (r.skippedNoSupplier > 0 && !fallbackSupplierId) {
      // 仕入先一覧をロードして選択ダイアログを出す
      const { data: sups } = await supabase.from("suppliers").select("id,name").order("name").limit(50000)
      setAllSuppliers((sups as { id: string; name: string }[]) || [])
      setFallbackProducts(r.productsNeedingSupplier)
      setSelectedFallbackKeys(new Set(r.productsNeedingSupplier.map(fallbackKey)))
      setFallbackPickerOrderIds(orderIds)
      // 既にプール追加されたものについても、後でまとめて結果表示するため一旦ここで return
      // ※ 既に追加された分は既に DB に書き込み済み
      if (r.pos.length > 0) {
        const lines = r.pos.map(p => `  ${p.supplier_name}: ${p.added_items}品`).join("\n")
        alert(`一部の商品はプールに追加しました:\n${lines}\n\n残り ${r.skippedNoSupplier}品 の仕入先を選択してください。`)
      }
      return
    }

    if (r.pos.length === 0) {
      if (r.skippedNoShortage > 0) {
        alert(`すべての商品の在庫が足りています。\n発注の必要はありません。`)
      } else {
        alert("発注対象がありません。")
      }
      return
    }

    // プール追加成功
    const lines = r.pos.map(p => `  ${p.supplier_name}: ${p.added_items}品`).join("\n")
    if (confirm(`✅ 発注プールに追加しました:\n${lines}\n\n発注プール画面に移動しますか？`)) {
      window.location.href = "/admin/purchase-orders/pool"
    }
  }

  // 一括削除（納品済み含む。警告強化）
  async function bulkDelete() {
    const ids = Array.from(selectedOrderIds)
    const targetOrders = orders.filter(o => ids.includes(o.id))
    const deliveredCount = targetOrders.filter(o => ["納品済み", "納品済"].includes(o.status)).length

    const msg = deliveredCount > 0
      ? `⚠️ ${targetOrders.length}件 を削除します。\nうち ${deliveredCount}件 は「納品済み」（業務記録）です。\n\n削除すると納品実績・請求書とのリンクが失われる可能性があります。\n\n本当によろしいですか？`
      : `${targetOrders.length}件 を削除します。\n明細も一緒に削除されます。\nよろしいですか？`
    const { data: delItems } = await supabase.from("order_items").select("id").in("order_id", ids)
    const poPlan = await planPoDetach((delItems || []).map(x => x.id as string))
    if (!confirm(msg + describePoDetach(poPlan))) return

    await releaseIfOpen(ids, "注文を一括削除")
    await supabase.from("order_items").delete().in("order_id", ids)
    const { error } = await supabase.from("orders").delete().in("id", ids)
    if (!error) await logOp("注文を一括削除", { entity: "order", detail: { ids: ids.map(x => x.slice(0, 8)), count: ids.length } })
    if (error) { alert("一括削除失敗: " + error.message); return }
    const poNotes = await applyPoDetach(poPlan, "注文の削除")
    setSelectedOrderIds(new Set())
    if (poNotes.length) alert("注文を削除しました。\n発注書について、確認してください:\n" + poNotes.join("\n"))
    fetchData({ silent: true })
  }

  const filtered = useMemo(() => {
    const k = norm(search)
    const k2 = romajiAlt(search) ? norm(romajiAlt(search)!) : ""   // ローマ字入力でもカタカナ商品を探せるように
    return orders.filter((o) => {
      const items = itemsByOrder.get(o.id) || []
      const clinic = clinicById.get(o.clinic_id)
      const target = norm(`${o.delivery_number || ""} ${o.status} ${clinic?.name || ""} ${items.map((i) => i.product_name || "").join(" ")}`)
      const matchSearch = !k || target.includes(k) || (!!k2 && target.includes(k2))

      if (statusFilter === "undelivered" && ["納品済み", "納品済", "キャンセル", "取消"].includes(o.status)) return false
      if (statusFilter === "delivered" && !["納品済み", "納品済"].includes(o.status)) return false
      if (statusFilter !== "undelivered" && statusFilter !== "delivered" && statusFilter !== "all" && o.status !== statusFilter) return false

      if (clinicFilter !== "all" && o.clinic_id !== clinicFilter) return false
      if (bizStateFilter !== "all" && businessState(o.id) !== bizStateFilter) return false
      if (gapOnly && !orderHasGap(o.id)) return false
      return matchSearch
    })
  }, [orders, itemsByOrder, clinicById, search, statusFilter, clinicFilter, bizStateFilter, gapOnly, productById, orderedAwaitingReceipt, orderedAwaitingReceiptByItemId, orderedAwaitingReceiptByOrderId])

  // 未納品の注文明細をCSVに書き出す（医院ごとに「何がまだ納品されていないか」を確認する用）。
  // 納品済み・キャンセル以外の注文が対象。医院の絞り込みと検索ワードは反映する（状態の絞り込みは無視して常に未納品）。
  function exportUndeliveredCSV() {
    const k = norm(search)
    // 検索ワードが納品書NO・医院名に当たった注文は全明細を出す。商品名・コードに当たった場合は、その商品の明細だけを出す
    // （同じ注文の関係ない商品まで付いてきて邪魔にならないように）
    const orderMatches = (o: Order) => norm(`${o.delivery_number || ""} ${clinicById.get(o.clinic_id)?.name || ""}`).includes(k)
    const itemMatches = (it: OrderItem) => norm(`${it.product_name || ""} ${(it.product_id ? productById.get(it.product_id)?.product_code : "") || ""}`).includes(k)
    const jst = (iso: string) => new Date(new Date(iso).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10)
    const targets = orders
      .filter(o => !["納品済み", "納品済", "キャンセル", "取消"].includes(o.status))
      .filter(o => clinicFilter === "all" || o.clinic_id === clinicFilter)
      .filter(o => !k || orderMatches(o) || (itemsByOrder.get(o.id) || []).some(itemMatches))
      .slice()
      .sort((a, b) => (clinicById.get(a.clinic_id)?.name || "").localeCompare(clinicById.get(b.clinic_id)?.name || "", "ja") || a.created_at.localeCompare(b.created_at))
    const rows: Record<string, unknown>[] = []
    for (const o of targets) {
      const orderHit = !k || orderMatches(o)
      for (const it of itemsByOrder.get(o.id) || []) {
        if (!orderHit && !itemMatches(it)) continue
        const p = it.product_id ? productById.get(it.product_id) : null
        const qty = Number(it.quantity || 0)
        const price = Number(it.price || 0)
        let state = "在庫不足"
        if (!it.product_id) state = "商品未登録"
        else if (itemAvailability.get(it.id)) state = "在庫あり"
        else if (orderedAwaitingReceipt.has(it.product_id)) state = "発注済・入荷待ち"
        rows.push({
          "医院名": clinicById.get(o.clinic_id)?.name || "",
          "納品書NO": o.delivery_number || "",
          "注文日": jst(o.created_at),
          "注文状態": o.status,
          "商品コード": p?.product_code || "",
          "商品名": it.product_name || p?.name || "",
          "数量": qty,
          "単価": price,
          "金額": qty * price,
          "在庫": p ? Number(p.stock || 0) : "",
          "状況": state,
        })
      }
    }
    if (rows.length === 0) { alert("書き出す未納品の明細がありません"); return }
    const cols = ["医院名", "納品書NO", "注文日", "注文状態", "商品コード", "商品名", "数量", "単価", "金額", "在庫", "状況"]
    downloadCSV(`未納品明細_${new Date().toISOString().slice(0, 10)}.csv`, toCSV(rows, cols))
  }

  // 医院別グループ
  const byClinic = useMemo(() => {
    const m = new Map<string, Order[]>()
    filtered.forEach((o) => {
      if (!m.has(o.clinic_id)) m.set(o.clinic_id, [])
      m.get(o.clinic_id)!.push(o)
    })
    // クリニック名でソート
    return Array.from(m.entries()).sort((a, b) => {
      const an = clinicById.get(a[0])?.name || ""
      const bn = clinicById.get(b[0])?.name || ""
      return an.localeCompare(bn, "ja")
    })
  }, [filtered, clinicById])

  // 統計
  const counts = useMemo(() => ({
    undelivered: orders.filter((o) => !["納品済み", "納品済", "キャンセル", "取消"].includes(o.status)).length,
    delivered: orders.filter((o) => ["納品済み", "納品済"].includes(o.status)).length,
    total: orders.length,
  }), [orders])

  // 業務状態バッジ別の件数（未納品の注文のみが対象。納品済・取消は集計しない）
  const bizStateCounts = useMemo(() => {
    const c: Record<BizState, number> = { delivered: 0, cancelled: 0, ready: 0, waiting: 0, partial: 0, need_po: 0 }
    orders.forEach((o) => {
      if (["納品済み", "納品済", "キャンセル", "取消"].includes(o.status)) return
      c[businessState(o.id)]++
    })
    return c
  }, [orders, itemsByOrder, productById, orderedAwaitingReceipt, orderedAwaitingReceiptByItemId, orderedAwaitingReceiptByOrderId])

  // GroupViewTabs 用の行データ（filtered を集計用に変換）
  const groupRows: GroupableRow[] = useMemo(() => filtered.map(o => ({
    id: o.id,
    date: o.created_at || "",
    party: clinicById.get(o.clinic_id)?.name || "(医院不明)",
    amount: Number(o.total_price || 0),
    items: (itemsByOrder.get(o.id) || []).map(it => ({
      name: it.product_name || "(不明)",
      quantity: Number(it.quantity || 0),
      price: Number(it.price || 0),
    })),
  })), [filtered, clinicById, itemsByOrder])

  function buildStatusPatch(status: string) {
    const now = new Date().toISOString()
    const patch: Record<string, unknown> = { status }
    if (status === "確認中") patch.confirmed_at = now
    if (status === "準備中") patch.prepared_at = now
    if (status === "納品済み") patch.delivered_at = now
    if (status === "キャンセル") patch.cancelled_at = now
    return patch
  }

  async function tryUpdate(ids: string[], patch: Record<string, unknown>) {
    // フル patch でトライ → 失敗（新スキーマ未適用）したら status だけで再試行
    let { error } = await supabase.from("orders").update(patch).in("id", ids)
    if (error) {
      const fallback: Record<string, unknown> = { status: patch.status }
      const r = await supabase.from("orders").update(fallback).in("id", ids)
      error = r.error
    }
    return error
  }

  // 受注処理で在庫から引いた分を、戻す（キャンセル・注文受付への差し戻し・削除のとき）。納品済みの注文は、対象外
  async function releaseIfOpen(ids: string[], reason: string) {
    const errs: string[] = []
    for (const id of ids) {
      const o = orders.find(x => x.id === id)
      if (!o || ["納品済み", "納品済"].includes(o.status)) continue
      const r = await releaseOrderStock(id, reason)
      errs.push(...r.errors)
    }
    if (errs.length) alert("在庫を戻す処理で、問題がありました。在庫を確認してください: " + errs.join(" / "))
  }
  const RELEASE_STATUSES = ["キャンセル", "取消", "注文受付", "確認中"]

  async function updateStatus(orderId: string, status: string) {
    const patch = buildStatusPatch(status)
    const err = await tryUpdate([orderId], patch)
    if (err) { alert("更新失敗: " + err.message); return }
    if (RELEASE_STATUSES.includes(status)) await releaseIfOpen([orderId], "注文を「" + status + "」に変更")
    setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, status, ...patch } : o)))
  }

  async function bulkUpdate(status: string) {
    if (selectedOrderIds.size === 0) return
    let deliveryDate: string | null = null
    // 納品済みは個別の納品日を選べるようにする
    if (status === "納品済み") {
      const today = new Date().toISOString().slice(0, 10)
      const input = prompt(`${selectedOrderIds.size}件を「納品済み」にします。\n納品日（YYYY-MM-DD）を入力してください。`, today)
      if (input === null) return
      deliveryDate = input.trim() || today
    } else {
      if (!confirm(`${selectedOrderIds.size}件を「${status}」にしますか？`)) return
    }
    const patch = buildStatusPatch(status)
    if (deliveryDate && status === "納品済み") patch.delivered_at = new Date(deliveryDate + "T12:00:00").toISOString()
    const err = await tryUpdate(Array.from(selectedOrderIds), patch)
    if (err) { alert("一括更新失敗: " + err.message); return }
    if (RELEASE_STATUSES.includes(status)) await releaseIfOpen(Array.from(selectedOrderIds), "注文を「" + status + "」に変更")
    setSelectedOrderIds(new Set())
    fetchData({ silent: true })
  }

  function toggleSelect(id: string) {
    setSelectedOrderIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  function toggleClinicOrders(clinicId: string, ids: string[]) {
    setSelectedOrderIds((prev) => {
      const next = new Set(prev)
      const allSelected = ids.every((id) => next.has(id))
      if (allSelected) ids.forEach((id) => next.delete(id))
      else ids.forEach((id) => next.add(id))
      return next
    })
  }

  function toggleOrderOpen(id: string) {
    setOpenOrderIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id); else next.add(id)
      return next
    })
  }

  function toggleClinicOpen(clinicId: string) {
    setOpenClinicIds((prev) => {
      const next = new Set(prev)
      if (next.has(clinicId)) next.delete(clinicId); else next.add(clinicId)
      return next
    })
  }

  if (loading) return <p className="text-gray-400 text-center py-12">読み込み中…</p>

  return (
    <div className="space-y-2">
      {/* 注文 / 見積 サブタブ */}
      <div className="flex items-center gap-1 border-b border-gray-200 mb-2">
        <div className="px-4 py-2 text-sm font-bold text-gray-900 border-b-2 border-emerald-500 -mb-px">
          🛒 注文
        </div>
        <Link href="/admin/quotes" className="px-4 py-2 text-sm text-gray-500 hover:text-gray-900 hover:bg-gray-50 rounded-t">
          📋 見積
        </Link>
      </div>

      {/* 🆕 医院Webからの新規注文アラート（最上部・目立つ表示） */}
      {(() => {
        const newOrders = orders
          .filter(o => o.source !== "admin" && o.status === "注文受付")
          .sort((a, b) => b.created_at.localeCompare(a.created_at))
        if (newOrders.length === 0) return null
        const fmtTimeAgo = (dt: string) => {
          const diffMin = Math.floor((Date.now() - parseDbDate(dt).getTime()) / 60000)
          if (diffMin < 1) return "今"
          if (diffMin < 60) return `${diffMin}分前`
          const diffHour = Math.floor(diffMin / 60)
          if (diffHour < 24) return `${diffHour}時間前`
          return `${Math.floor(diffHour / 24)}日前`
        }
        return (
          <div className="rounded-lg p-3 animate-pulse-soft" style={{ background: "linear-gradient(135deg,#fee2e2,#fecaca)", border: "2px solid #ef4444" }}>
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-bold text-red-900">🆕 医院Webから新規注文 {newOrders.length}件 (要対応)</span>
              <span className="text-[11px] text-red-700">最新順</span>
            </div>
            <div className="bg-white rounded p-2 max-h-60 overflow-auto">
              {newOrders.slice(0, 10).map(o => {
                const cl = clinicById.get(o.clinic_id)
                return (
                  <div key={o.id} className="flex items-center justify-between py-1 border-b border-gray-100 last:border-0 text-xs">
                    <span className="font-bold text-gray-900">{cl?.name || "(医院不明)"}</span>
                    <span className="text-[11px] text-gray-500 mx-2">{fmtTimeAgo(o.created_at)}</span>
                    <span className="text-gray-600 mx-2 font-mono text-[11px]">{o.delivery_number || o.id.slice(0, 8)}</span>
                    <span className="font-bold text-gray-900 tabular-nums mr-2">{fmtYen(o.total_price || 0)}</span>
                    <button
                      onClick={() => updateStatus(o.id, "確認中")}
                      className="text-[11px] px-2 py-0.5 bg-emerald-600 text-white rounded hover:bg-emerald-700"
                      title="この注文を「確認中」に進めて、新規アラートから外す">
                      確認
                    </button>
                  </div>
                )
              })}
              {newOrders.length > 10 && (
                <p className="text-[11px] text-gray-500 text-center mt-1">他 {newOrders.length - 10}件 ...</p>
              )}
            </div>
          </div>
        )
      })()}

      <div className="flex items-center flex-wrap gap-2">
        <h1 style={{ fontSize: 20, fontWeight: 800, color: "#111827" }}>
          注文管理
          <span className="ml-2 text-xs font-normal text-gray-400">該当 {filtered.length}/全{orders.length} ・ 未納品 {counts.undelivered} ・ 納品済 {counts.delivered}</span>
        </h1>
        <Link href="/admin/orders/new" className="px-3 py-1.5 bg-emerald-600 text-white text-xs font-bold rounded hover:bg-emerald-700">
          ＋ 新規注文
        </Link>
        <Link href="/admin/shipping" className="px-3 py-1.5 bg-blue-600 text-white text-xs font-bold rounded hover:bg-blue-700">
          🚚 出荷準備
        </Link>
        <button onClick={exportUndeliveredCSV} className="px-3 py-1.5 bg-white border border-gray-300 text-gray-700 text-xs font-bold rounded hover:bg-gray-50" title="未納品の注文明細をCSVに書き出します（医院の絞り込みと検索を反映。商品名で検索したときは、その商品の明細だけ）">
          📥 未納品CSV
        </button>
        {/* ビュー切替 */}
        <div className="hidden md:flex bg-gray-100 rounded-lg p-0.5 text-xs">
          <button onClick={() => setView("byClinic")} className={"px-3 py-1.5 rounded font-bold " + (view === "byClinic" ? "bg-white shadow text-gray-900" : "text-gray-500")}>
            🏥 医院別
          </button>
          <button onClick={() => setView("flat")} className={"px-3 py-1.5 rounded font-bold " + (view === "flat" ? "bg-white shadow text-gray-900" : "text-gray-500")}>
            📋 一覧
          </button>
        </div>
      </div>

      {/* フィルタ */}
      <div className="grid grid-cols-2 gap-1.5 md:flex md:items-center bg-gray-50 p-2 rounded-lg md:flex-wrap" style={{ border: "1px solid #e8eaed" }}>
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="納品書No・医院・商品で検索"
          lang="ja"
          className="col-span-2 md:flex-1 md:min-w-[180px] px-2.5 py-1.5 border border-gray-200 rounded text-sm bg-white"
        />
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="w-full md:w-auto px-2 py-1.5 border border-gray-200 rounded text-sm bg-white">
          <option value="undelivered">未納品のみ ({counts.undelivered})</option>
          <option value="delivered">納品済のみ ({counts.delivered})</option>
          <option value="all">すべて ({counts.total})</option>
          <optgroup label="細かいステータス">
            {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
          </optgroup>
        </select>
        <ClinicSelect clinics={clinics} value={clinicFilter} onChange={setClinicFilter} allValue="all" allLabel="全医院" className="col-span-2 md:col-span-1 order-last md:order-none w-full md:w-auto md:max-w-[200px]" style={{ width: "100%" }} />
        <select value={bizStateFilter} onChange={(e) => setBizStateFilter(e.target.value as "all" | BizState)} className="w-full md:w-auto px-2 py-1.5 border border-gray-200 rounded text-sm bg-white">
          <option value="all">業務状態すべて</option>
          {(Object.keys(BIZ_BADGES) as BizState[]).map((s) => (
            <option key={s} value={s}>{BIZ_BADGES[s].icon} {BIZ_BADGES[s].label} ({bizStateCounts[s]})</option>
          ))}
        </select>
        <label className="text-[12px] text-red-700 flex items-center gap-1 whitespace-nowrap" title="注文の数と、発注・入荷・在庫の数が合わない注文だけを出す"><input type="checkbox" checked={gapOnly} onChange={e => setGapOnly(e.target.checked)} />⚠ 注文数と発注数が違う注文だけ</label>
        <Link href="/admin/operation-log" className="text-[12px] text-gray-500 underline whitespace-nowrap">操作の記録を見る</Link>
        <Link href="/admin/orders/mismatch" className="text-[12px] text-red-700 underline whitespace-nowrap">数が違う明細を日付別に見る</Link>
      </div>

      {/* バルクアクション: 業務フロー順（見積→納品 + 不足発注） */}
      {selectedOrderIds.size > 0 && (() => {
        const ids = Array.from(selectedOrderIds)
        // 選択された注文すべての在庫不足品をカウント
        const selectedShort = ids.reduce((sum, oid) => sum + stockState(oid).short, 0)
        const selectedItems = ids.reduce((sum, oid) => sum + (itemsByOrder.get(oid)?.length || 0), 0)
        const selectedOk = selectedItems - selectedShort
        return (
          <div className="bg-blue-50 rounded-lg p-2 flex items-center gap-2 text-xs flex-wrap" style={{ border: "1px solid #c7d2fe" }}>
            <span className="font-bold text-blue-900">{selectedOrderIds.size}件選択中</span>
            <span className="text-[11px] text-gray-600">
              在庫: <span className="text-emerald-700 font-bold">🟢{selectedOk}</span> / <span className={selectedShort > 0 ? "text-red-600 font-bold" : "text-gray-400"}>🔴{selectedShort}不足</span>
            </span>
            <button
              onClick={() => {
                if (ids.length === 1) {
                  window.location.href = `/admin/quotes/create?from_order=${ids[0]}`
                } else {
                  if (!confirm(`${ids.length}件を1つの見積書にまとめて作成します。よろしいですか？`)) return
                  window.location.href = `/admin/quotes/create?from_orders=${ids.join(",")}`
                }
              }}
              className="px-3 py-1 bg-indigo-100 text-indigo-800 rounded font-bold"
            >📋 見積書作成</button>
            {selectedShort > 0 && (
              <button
                onClick={() => addToPool(ids)}
                className="px-3 py-1 bg-amber-500 text-white rounded font-bold"
                title="不足商品を仕入先別の発注プールに追加（後で一括発注確定）"
              >🛒 プールに追加 ({selectedShort}品)</button>
            )}
            <button
              onClick={() => {
                window.location.href = `/admin/shipping?orders=${ids.join(",")}`
              }}
              className="px-3 py-1 bg-emerald-600 text-white rounded font-bold"
              title="出荷準備ページで納品書を発行"
            >📄 納品書作成</button>
            <button onClick={() => bulkUpdate("キャンセル")} className="px-3 py-1 bg-gray-400 text-white rounded">キャンセル</button>
            {(() => {
              // 選択中で削除可能な件数（納品済みは除外）
              return ids.length > 0 ? (
                <button onClick={bulkDelete}
                  className="px-3 py-1 bg-red-600 text-white rounded font-bold"
                  title="選択した注文を削除（納品済み含む。警告あり）">
                  🗑 一括削除 ({ids.length})
                </button>
              ) : null
            })()}
            <button onClick={() => setSelectedOrderIds(new Set())} className="ml-auto text-gray-500 underline">選択解除</button>
          </div>
        )
      })()}

      {/* ── スマホ専用: 注文カード（パソコンでは表示しない） ── */}
      <div className="md:hidden space-y-2">
        {filtered.length === 0 ? (
          <p className="text-center text-gray-400 py-8">該当注文なし</p>
        ) : (
          filtered.slice().sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, mobileLimit).map((o) => {
            const clinic = clinicById.get(o.clinic_id)
            const items = itemsByOrder.get(o.id) || []
            const biz = businessState(o.id)
            const ss = stockState(o.id)
            const sc = STATUS_COLORS[o.status] || STATUS_COLORS["キャンセル"]
            const isOpen = openOrderIds.has(o.id)
            const shown = isOpen ? items : items.slice(0, 2)
            return (
              <div key={o.id} className="bg-white rounded-xl p-3 shadow-sm" style={{ border: "1px solid #e5e7eb" }}>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-bold text-[15px] text-gray-900 min-w-0" title={clinic?.name || "医院不明"}><ClinicName name={clinic?.name} badge={clinic?.badge_label} fallback="医院不明" /></div>
                    <div className="text-[11px] text-gray-500 font-mono">{o.delivery_number || o.id.slice(0, 8)}　{parseDbDate(o.created_at).toLocaleString("ja-JP", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}</div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-bold text-[15px]">{fmtYen(o.total_price || 0)}</div>
                    <select value={o.status} onChange={(e) => updateStatus(o.id, e.target.value)} className="mt-0.5 rounded text-[11px] font-bold border-0" style={{ background: sc.bg, color: sc.color, minHeight: 28, fontSize: 12 }}>
                      {STATUSES.map((st) => <option key={st}>{st}</option>)}
                    </select>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                  <BizBadgeWithCount state={biz} shortCount={ss.short} />
                  <SourceBadge source={o.source} />
                  {o.note?.includes("【医院修正】") && <ClinicEditBadge />}
                  {o.note && <span className="bg-slate-100 text-red-600 font-medium border border-slate-300 px-1.5 py-0.5 rounded text-[11px]">{o.note.length > 24 ? o.note.slice(0, 24) + "…" : o.note}</span>}
                </div>

                {items.length > 0 && (
                  <div className="mt-2 rounded-lg bg-gray-50 px-2 py-1.5 space-y-1">
                    {shown.map((it) => {
                      const ok = it.product_id ? (itemAvailability.get(it.id) ?? false) : false
                      return (
                        <div key={it.id} className="flex items-center gap-2 text-[13px]">
                          <span title={ok ? "在庫あり" : "在庫不足"}>{ok ? "🟢" : "🔴"}</span>
                          <span className="flex-1 min-w-0 truncate">{it.product_name || "(商品名なし)"}</span>
                          <span className="font-bold shrink-0">×{it.quantity}</span>
                        </div>
                      )
                    })}
                    {items.length > 2 && (
                      <button onClick={() => toggleOrderOpen(o.id)} className="w-full text-center text-[12px] text-blue-700 py-1">
                        {isOpen ? "▲ 閉じる" : `▼ 他${items.length - 2}件を表示`}
                      </button>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-3 gap-2 mt-3">
                  <Link href={`/admin/orders/${o.id}/edit?${fromQ}`} className="flex items-center justify-center rounded-lg border border-gray-300 text-[13px] font-bold text-gray-700" style={{ minHeight: 44 }}>✏️ 編集</Link>
                  {biz === "ready" ? (
                    <Link href={`/admin/shipping?orders=${o.id}`} className="flex items-center justify-center rounded-lg bg-emerald-600 text-white text-[13px] font-bold" style={{ minHeight: 44 }}>→ 納品</Link>
                  ) : ss.short > 0 ? (
                    <Link href="/admin/receiving-from-po" className="flex items-center justify-center rounded-lg border border-amber-300 bg-amber-50 text-amber-800 text-[13px] font-bold" style={{ minHeight: 44 }}>📦 入荷</Link>
                  ) : (
                    <span className="flex items-center justify-center rounded-lg bg-gray-100 text-gray-400 text-[13px]" style={{ minHeight: 44 }}>—</span>
                  )}
                  <Link href={`/admin/quotes/create?from_order=${o.id}`} className="flex items-center justify-center rounded-lg border border-indigo-200 bg-indigo-50 text-indigo-700 text-[13px] font-bold" style={{ minHeight: 44 }}>📋 見積</Link>
                </div>
              </div>
            )
          })
        )}
        {filtered.length > mobileLimit && (
          <button onClick={() => setMobileLimit((n) => n + 30)} className="w-full rounded-xl border border-gray-300 bg-white text-[14px] font-bold text-gray-700" style={{ minHeight: 48 }}>
            もっと見る（残り {filtered.length - mobileLimit} 件）
          </button>
        )}
      </div>

      <div className="hidden md:block">
      <GroupViewTabs value={groupView} onChange={setGroupView} rows={groupRows} partyLabel="医院">
      {/* 医院別ビュー */}
      {view === "byClinic" && (
        <div className="space-y-2">
          {byClinic.length === 0 ? (
            <p className="text-center text-gray-400 py-8">該当注文なし</p>
          ) : byClinic.map(([clinicId, clinicOrders]) => {
            const clinic = clinicById.get(clinicId)
            const open = openClinicIds.has(clinicId)
            const total = clinicOrders.reduce((s, o) => s + (o.total_price || 0), 0)
            const undelivered = clinicOrders.filter((o) => !["納品済み", "納品済", "キャンセル", "取消"].includes(o.status)).length
            // 在庫サマリ（未納品の注文のみ集計）
            const undeliveredOrders = clinicOrders.filter((o) => !["納品済み", "納品済", "キャンセル", "取消"].includes(o.status))
            const stockSummary = undeliveredOrders.reduce((s, o) => {
              const ss = stockState(o.id)
              return { ok: s.ok + ss.ok, short: s.short + ss.short }
            }, { ok: 0, short: 0 })
            // 業務状態の集計（医院グループのサマリーバッジ用）
            const bizCounts = clinicOrders.reduce((acc, o) => {
              const s = businessState(o.id)
              acc[s] = (acc[s] || 0) + 1
              return acc
            }, {} as Record<string, number>)
            const allSelected = clinicOrders.every((o) => selectedOrderIds.has(o.id))
            const someSelected = clinicOrders.some((o) => selectedOrderIds.has(o.id))
            return (
              <div key={clinicId} className="bg-white rounded-lg overflow-hidden" style={{ border: "1px solid #e8eaed" }}>
                {/* 医院ヘッダー */}
                <div className="flex items-center gap-2 px-3 py-2 bg-gray-50 border-b border-gray-200 cursor-pointer" onClick={() => toggleClinicOpen(clinicId)}>
                  <input
                    type="checkbox"
                    checked={allSelected}
                    ref={(el) => { if (el) el.indeterminate = someSelected && !allSelected }}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => toggleClinicOrders(clinicId, clinicOrders.map((o) => o.id))}
                  />
                  <span className="text-base" style={{ width: 14, flexShrink: 0 }}>{open ? "▼" : "▶"}</span>
                  {/* 医院名は長さがバラバラだと後ろのバッジ列がずれるため、幅を固定してはみ出し部分は省略表示にする */}
                  <span className="font-bold text-gray-900" title={clinic?.name || "医院不明"}
                    style={{ width: 290, flexShrink: 0, overflow: "hidden", whiteSpace: "nowrap" }}>
                    <ClinicName name={clinic?.name} badge={clinic?.badge_label} fallback="医院不明" />
                  </span>
                  <span className="text-xs text-gray-500" style={{ width: 32, flexShrink: 0 }}>{clinicOrders.length}件</span>
                  {/* 業務状態サマリー */}
                  {(() => {
                    const total = clinicOrders.length
                    const delivered = bizCounts.delivered || 0
                    const cancelled = bizCounts.cancelled || 0
                    const finished = delivered + cancelled
                    const allDelivered = delivered === total && total > 0
                    const allFinished = finished === total && total > 0
                    // 全件納品済み（取消なし） → 「✅ 全件納品済」
                    if (allDelivered) {
                      return (
                        <span className="text-[11px] font-bold px-2 py-0.5 rounded inline-flex items-center gap-1"
                          style={{ background: "#dcfce7", color: "#15803d", border: "1px solid #86efac" }}>
                          ✅ 全件納品済
                        </span>
                      )
                    }
                    // 全件完了（一部取消含む） → 納品N+取消M
                    if (allFinished) {
                      return (
                        <span className="flex items-center gap-1 flex-wrap">
                          {delivered > 0 && (
                            <span className="text-[11px] font-bold px-1.5 py-0.5 rounded"
                              style={{ background: "#dcfce7", color: "#15803d", border: "1px solid #86efac" }}>
                              ✅ 納品済 {delivered}
                            </span>
                          )}
                          {cancelled > 0 && (
                            <span className="text-[11px] font-bold px-1.5 py-0.5 rounded"
                              style={{ background: "#f3f4f6", color: "#6b7280", border: "1px solid #d1d5db" }}>
                              ✕ 取消 {cancelled}
                            </span>
                          )}
                        </span>
                      )
                    }
                    // 進行中あり: 進行中バッジ + 完了済件数（小さく）
                    // バッジは種類ごとに固定の列幅で並べる（無い場合も空枠を確保）
                    // → 医院ごとにバッジの有無が違っても、同じ種類のバッジは常に同じ横位置に並ぶ
                    // 幅はラベルの長さに合わせる（「一部要発注」は5文字あるため広めに確保）
                    const BADGE_SLOT_WIDTH: Record<string, number> = {
                      need_po: 76, partial: 110, waiting: 92, ready: 92,
                    }
                    return (
                      <span className="flex items-center gap-1 ml-2">
                        {(["need_po", "partial", "waiting", "ready"] as const).map(s => (
                          <span key={s} style={{ width: BADGE_SLOT_WIDTH[s], flexShrink: 0 }}>
                            {bizCounts[s] ? (
                              <span className="text-[11px] font-bold px-1.5 py-0.5 rounded inline-flex items-center gap-0.5 whitespace-nowrap"
                                style={{ background: BIZ_BADGES[s].bg, color: BIZ_BADGES[s].color, border: `1px solid ${BIZ_BADGES[s].border}` }}>
                                {BIZ_BADGES[s].icon}{BIZ_BADGES[s].label} {bizCounts[s]}
                              </span>
                            ) : null}
                          </span>
                        ))}
                        {finished > 0 && (
                          <span className="text-[11px] text-gray-500" title={`納品済 ${delivered} / 取消 ${cancelled}`}>
                            （納品済 {delivered}/{total}{cancelled > 0 ? ` ・取消 ${cancelled}` : ""}）
                          </span>
                        )}
                      </span>
                    )
                  })()}
                  <div className="flex-1" />
                  {/* 医院単位で「不足分を発注」ボタン。バッジの数が医院ごとに違うと
                      ボタンの横位置がバラバラになって揃わないため、右端に固定する */}
                  {stockSummary.short > 0 && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        addToPool(undeliveredOrders.map(o => o.id))
                      }}
                      className="text-[11px] font-bold px-2 py-0.5 rounded bg-amber-500 text-white hover:bg-amber-600 flex-shrink-0"
                      title="この医院の不足分を発注プールに追加"
                    >🛒 プール追加</button>
                  )}
                  <span className="text-sm font-bold text-gray-900 flex-shrink-0" style={{ minWidth: 90, textAlign: "right" }}>{fmtYen(total)}</span>
                </div>

                {/* 注文リスト */}
                {open && (
                  <table className="w-full text-xs">
                    <thead className="bg-gray-50 border-b border-gray-200">
                      <tr className="text-[11px] text-gray-500 uppercase">
                        <th className="px-2 py-1 text-center w-8"></th>
                        <th className="px-2 py-1 text-left w-24">状態</th>
                        <th className="px-2 py-1 text-center w-32">業務状態</th>
                        <th className="px-2 py-1 text-center w-16">経路</th>
                        <th className="px-2 py-1 text-left w-32">納品書No</th>
                        <th className="px-2 py-1 text-left w-24">日時</th>
                        <th className="px-2 py-1 text-right w-24">金額</th>
                        <th className="px-2 py-1 text-left w-36">備考</th>
                        <th className="px-2 py-1 text-center w-40">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {clinicOrders.map((o, i) => {
                        const sc = STATUS_COLORS[o.status] || STATUS_COLORS["キャンセル"]
                        const items = itemsByOrder.get(o.id) || []
                        const isOpen = openOrderIds.has(o.id)
                        const ss = stockState(o.id)
                        const biz = businessState(o.id)
                        return (
                          <>
                            <tr key={o.id} data-testid={`order-row-${o.id}`} className={"border-b border-gray-100 " + (selectedOrderIds.has(o.id) ? "bg-blue-100" : i % 2 === 0 ? "" : "bg-gray-50/30")}>
                              <td className="px-2 py-1 text-center">
                                <input type="checkbox" checked={selectedOrderIds.has(o.id)} onChange={() => toggleSelect(o.id)} />
                              </td>
                              <td className="px-2 py-1">
                                <select value={o.status} onChange={(e) => updateStatus(o.id, e.target.value)} className="px-1.5 py-0.5 rounded text-[11px] font-bold border-0 cursor-pointer w-full" style={{ background: sc.bg, color: sc.color }}>
                                  {STATUSES.map((s) => <option key={s}>{s}</option>)}
                                </select>
                              </td>
                              <td className="px-2 py-1 text-center">
                                <BizBadgeWithCount state={biz} shortCount={ss.short} />
                              </td>
                              <td className="px-2 py-1 text-center">
                                <SourceBadge source={o.source} />
                                {o.note?.includes("【医院修正】") && <ClinicEditBadge />}
                              </td>
                              <td className="px-2 py-1 font-mono text-[11px] text-gray-600">{o.delivery_number || o.id.slice(0, 8)}</td>
                              <td className="px-2 py-1 text-[11px] text-gray-500">{renderOrderDate(o)}</td>
                              <td className="px-2 py-1 text-right text-[12px] font-bold">{fmtYen(o.total_price || 0)}</td>
                              <td className="px-2 py-1 text-[11px] text-gray-500 max-w-[140px]">
                                {o.note ? <span className="bg-slate-100 text-red-600 font-medium border border-slate-300 px-1.5 py-0.5 rounded text-[11px]" title={o.note}>{o.note.length > 20 ? o.note.slice(0, 20) + "…" : o.note}</span> : ""}
                              </td>
                              <td className="px-2 py-1 text-center whitespace-nowrap">
                                <button onClick={() => toggleOrderOpen(o.id)} className="text-[11px] px-1.5 py-0.5 rounded border border-gray-200 hover:bg-gray-50 mr-1" title="明細を開閉">{isOpen ? "−" : "+"}</button>
                                <Link href={`/admin/orders/${o.id}/edit?${fromQ}`}><button className="text-[11px] px-1.5 py-0.5 rounded border border-gray-200 hover:bg-gray-50 mr-1" title="編集">編</button></Link>
                                {/* 出荷可能なら「納品」ボタン目立つ表示 */}
                                {biz === "ready" && (
                                  <Link href={`/admin/shipping?orders=${o.id}`}>
                                    <button className="text-[11px] px-2 py-0.5 rounded bg-emerald-600 text-white font-bold hover:bg-emerald-700 mr-1" title="出荷準備画面で納品書発行">→納品</button>
                                  </Link>
                                )}
                                {ss.short > 0 && (
                                  <Link href="/admin/receiving-from-po">
                                    <button className="text-[11px] px-1.5 py-0.5 rounded border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 mr-1" title="不足商品の入荷処理を行う">📦 入荷</button>
                                  </Link>
                                )}
                                <Link href={`/admin/deliveries/${o.id}`}><button className="text-[11px] px-1.5 py-0.5 rounded border border-purple-200 bg-purple-50 text-purple-700 hover:bg-purple-100 mr-1" title="LOT番号を入力して納品書に記載">LOT</button></Link>
                                <Link href={`/admin/orders/new?copy=${o.id}`}><button className="text-[11px] px-1.5 py-0.5 rounded border border-gray-200 hover:bg-blue-50 text-blue-700 mr-1" title="この注文を複製">📋</button></Link>
                                <Link href={`/admin/quotes/create?from_order=${o.id}`}><button className="text-[11px] px-1.5 py-0.5 rounded border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 mr-1" title="見積書発行">見積</button></Link>
                                {ss.short > 0 && (
                                  <button
                                    onClick={() => addToPool([o.id])}
                                    className="text-[11px] px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100 mr-1"
                                    title="不足分を発注プールに追加">プール</button>
                                )}
                                <button onClick={() => deleteOrder(o.id, o.delivery_number)} className="text-[11px] px-1.5 py-0.5 rounded border border-red-200 bg-red-50 text-red-700 hover:bg-red-100" title="この注文を削除（納品済みは強い警告あり）">🗑</button>
                              </td>
                            </tr>
                            {isOpen && (
                              <tr key={o.id + "-d"} className="bg-yellow-50">
                                <td colSpan={9} className="px-4 py-2">
                                  {items.length === 0 ? <p className="text-[11px] text-gray-400">明細なし</p> : (() => {
                                    const receivableItems = items
                                      .map(it => {
                                        const p = it.product_id ? productById.get(it.product_id) : null
                                        const stock = Number(p?.stock || 0)
                                        const qty = Number(it.quantity || 0)
                                        const need = receiveNeedFor(it, stock)  // 在庫が足りない行は不足数、在庫を使わず発注した行は発注数
                                        const deliveredSoFar = receivedOf(it)
                                        const enough = stock >= remainingNeed(it)
                                        const delivered = deliveredSoFar >= need
                                        return { it, enough, delivered, need, qty: Math.max(0, need - deliveredSoFar) }
                                      })
                                      .filter(x => x.need > 0 && !x.delivered)
                                    const selectedInOrder = receivableItems.filter(x => receiveSelectedIds.has(x.it.id))
                                    return (
                                    <div className="overflow-x-auto">
                                    {receivableItems.length > 0 && (
                                      <div className="flex items-center gap-2 mb-1">
                                        <button
                                          onClick={() => bulkReceiveItems(selectedInOrder.map(x => ({ id: x.it.id, productId: x.it.product_id, productName: x.it.product_name || "(不明)", qty: Number(receiveQtyFor(x.it.id, x.qty)), max: x.qty })))}
                                          disabled={selectedInOrder.length === 0 || receivingItemId === "__bulk__"}
                                          className="text-[11px] px-2 py-1 rounded border border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:opacity-40 font-bold">
                                          {receivingItemId === "__bulk__" ? "処理中…" : `☑ 選択した商品を一括入荷（${selectedInOrder.length}）`}
                                        </button>
                                      </div>
                                    )}
                                    {(() => {
                      if (["納品済み", "納品済", "キャンセル"].includes(o.status)) return null
                      const shipCand = items.filter(it => it.product_id && Number(productById.get(it.product_id)?.stock || 0) >= remainingNeed(it))
                      if (shipCand.length === 0) return null
                      const shipIds = items.filter(it => shipSelectedIds.has(it.id) && shipCand.some(c => c.id === it.id)).map(it => it.id)
                      return (
                        <div className="flex items-center gap-2 mb-1">
                          <button onClick={() => shipSelectedItems(o.id, shipIds)} disabled={shipIds.length === 0 || shipBusy}
                            className="text-[11px] px-2 py-1 rounded border border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:opacity-40 font-bold"
                            title="チェックを付けた商品だけ、別の注文に分けて、納品書を作ります。残りは、この注文に残ります">
                            {shipBusy ? "処理中…" : `📄 選択した商品だけ納品書を作る（${shipIds.length}）`}
                          </button>
                          <span className="text-[11px] text-gray-500">在庫が「OK」の商品の、左のチェックを付けてください</span>
                        </div>
                      )
                    })()}
                    <table className="w-full text-[11px]" style={{ minWidth: 640 }}>
                                      <thead className="text-[12px] text-gray-500">
                                        <tr>
                                          <th className="text-left px-1 py-0.5 w-16">在庫</th>
                                          <th className="text-left px-1 py-0.5">商品名</th>
                                          <th className="text-right px-1 py-0.5 w-12">数量</th>
                                          <th className="text-right px-1 py-0.5 w-20">仕入</th>
                                          <th className="text-right px-1 py-0.5 w-20">定価</th>
                                          <th className="text-right px-1 py-0.5 w-24">販売価格</th>
                                          <th className="text-right px-1 py-0.5 w-20">粗利</th>
                                          <th className="text-right px-1 py-0.5 w-14">粗利%</th>
                                          <th className="text-right px-1 py-0.5 w-24">小計</th>
                                          <th className="text-center px-1 py-0.5 w-20">入荷</th>
                                          <th className="text-center px-1 py-0.5 w-16">発注</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {items.map((it) => {
                                          const p = it.product_id ? productById.get(it.product_id) : null
                                          const stock = Number(p?.stock || 0)
                                          const enough = stock >= remainingNeed(it)
                                          const cost = Number(p?.cost || 0)
                                          const listPrice = Number(p?.price || 0)
                                          const sellPrice = Number(it.price || 0)
                                          const qty = Number(it.quantity || 0)
                                          const lineSubtotal = sellPrice * qty
                                          const lineCost = cost * qty
                                          const gross = sellPrice - cost
                                          const grossRate = sellPrice > 0 ? Math.round(gross / sellPrice * 1000) / 10 : 0
                                          return (
                                            <tr key={it.id} className="border-b border-gray-100">
                                              <td className="px-1 py-0.5">
                                                {enough && it.product_id && !["納品済み", "納品済", "キャンセル"].includes(o.status) && (
                  <input type="checkbox" className="mr-1 align-middle" checked={shipSelectedIds.has(it.id)} onChange={() => toggleShipSelect(it.id)} onClick={e => e.stopPropagation()} title="この商品だけ納品書を作る（在庫あり）" />
                )}
<span className={"text-[11px] font-bold px-1 py-0.5 rounded " + (enough ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-700")}>
                                                  {enough ? "OK" : `0`}
                                                </span>
                                              </td>
                                              <td className="px-1 py-0.5 whitespace-nowrap">{it.product_name || "(不明)"}{it.lot_number && <span className="ml-1 text-sky-700">LOT:{it.lot_number}</span>}{it.note && <span className="ml-1 text-amber-700">※{it.note}</span>}{p?.manufacturer && <span className="text-gray-400 ml-1">［{p.manufacturer}］</span>}<ManagedBadge location={p?.location} />{flowTag(it, o)}</td>
                                              <td className="px-1 py-0.5 text-right tabular-nums">{canEditQty(o, it) ? <InlineNumber label="数量" value={qty} min={1} onSave={v => saveLine(o, it, { quantity: v })} /> : qty}</td>
                                              <td className="px-1 py-0.5 text-right tabular-nums text-gray-500">{fmtYen(cost)}</td>
                                              <td className="px-1 py-0.5 text-right tabular-nums text-gray-500">{fmtYen(listPrice)}</td>
                                              <td className="px-1 py-0.5 text-right tabular-nums font-bold">{canEditPrice(o) ? <InlineNumber label="販売価格" value={sellPrice} min={0} onSave={v => saveLine(o, it, { price: v })} /> : fmtYen(sellPrice)}</td>
                                              <td className={"px-1 py-0.5 text-right tabular-nums " + (gross >= 0 ? "text-gray-700" : "text-red-600 font-bold")}>{fmtYen(gross)}</td>
                                              <td className={"px-1 py-0.5 text-right tabular-nums " + (grossRate < 20 && cost > 0 ? "text-red-600 font-bold" : "text-gray-500")}>{cost > 0 ? `${grossRate}%` : "—"}</td>
                                              <td className="px-1 py-0.5 text-right tabular-nums font-bold">{fmtYen(lineSubtotal)}</td>
                                              <td className="px-1 py-0.5 text-center">
                                                {receiveNeedFor(it, stock) > 0 && receivedOf(it) >= receiveNeedFor(it, stock) ? (
                                                  <div className="flex items-center gap-1 justify-center">
                                                    <span className="text-[11px] text-emerald-700 font-bold">✅入荷済み</span>
                                                    <button
                                                      onClick={() => undoReceiveItem(it.id)}
                                                      disabled={receivingItemId === it.id}
                                                      className="text-[11px] px-1 py-0.5 rounded border border-gray-200 text-gray-500 hover:bg-gray-50 disabled:opacity-50"
                                                      title="間違えて入荷済みにした場合、取り消す">取消</button>
                                                  </div>
                                                ) : receiveNeedFor(it, stock) > 0 && (() => {
                                                  const remaining = Math.max(0, receiveNeedFor(it, stock) - receivedOf(it))
                                                  return (
                                                  <div className="flex items-center gap-1 justify-center">
                                                    <input type="checkbox"
                                                      checked={receiveSelectedIds.has(it.id)}
                                                      onChange={() => toggleReceiveSelect(it.id)}
                                                      onClick={e => e.stopPropagation()}
                                                      title="選択して一括入荷の対象にする" />
                                                    <input type="number" min={1} max={remaining}
                                                      value={receiveQtyFor(it.id, remaining)}
                                                      onChange={e => setReceiveQtyByItem(prev => ({ ...prev, [it.id]: e.target.value }))}
                                                      onClick={e => e.stopPropagation()}
                                                      className="w-12 px-1 py-0.5 border border-gray-200 rounded text-[11px] text-right" />
                                                    <button
                                                      onClick={() => quickReceiveItem(it.id, it.product_id, it.product_name || "(不明)", remaining)}
                                                      disabled={receivingItemId === it.id}
                                                      className="text-[11px] px-1.5 py-0.5 rounded border border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                                                      title="この商品だけその場で入荷する">
                                                      {receivingItemId === it.id ? "…" : "＋入荷"}
                                                    </button>
                                                  </div>
                                                  )
                                                })()}
                                              </td>
                                              <td className="px-1 py-0.5 text-center">
                                                {forcedItemIds.has(it.id) ? (
                                                  <span className="text-[11px] font-bold text-teal-700" title="この明細は既に発注プールへ追加済みです。「プール追加」の自動追加とは重複しません。">✅ 発注済み</span>
                                                ) : (
                                                  <button
                                                    onClick={() => forceOrderItem(it.id, it.product_name || "(不明)", Number(it.quantity || 0))}
                                                    disabled={forcingItemId === it.id}
                                                    className="text-[11px] px-1.5 py-0.5 rounded border border-orange-300 bg-orange-50 text-orange-700 hover:bg-orange-100 disabled:opacity-50"
                                                    title="数量を指定して発注プールへ追加する">
                                                    {forcingItemId === it.id ? "…" : "強制発注"}
                                                  </button>
                                                )}
                                              </td>
                                            </tr>
                                          )
                                        })}
                                      </tbody>
                                    </table>
                                    </div>
                                    )
                                  })()}
                                </td>
                              </tr>
                            )}
                          </>
                        )
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )
          })}
        </div>
      )}

      {/* フラットビュー */}
      {view === "flat" && (
        <div className="bg-white rounded overflow-auto" style={{ border: "1px solid #d0d0d0", maxHeight: "calc(100vh - 280px)" }}>
          <table className="w-full text-xs" style={{ borderCollapse: "collapse" }}>
            <thead className="sticky top-0 bg-gray-100">
              <tr className="text-[11px] text-gray-700 font-bold border-b-2 border-gray-300">
                <th className="px-2 py-1.5 text-center w-8"></th>
                <th className="px-2 py-1.5 text-left w-24">状態</th>
                <th className="px-2 py-1.5 text-center w-32">業務状態</th>
                <th className="px-2 py-1.5 text-center w-16">経路</th>
                <th className="px-2 py-1.5 text-left w-28">納品書No</th>
                <th className="px-2 py-1.5 text-left">医院</th>
                <th className="px-2 py-1.5 text-left w-28">日付</th>
                <th className="px-2 py-1.5 text-right w-24">金額</th>
                <th className="px-2 py-1.5 text-left w-36">備考</th>
                <th className="px-2 py-1.5 text-center w-40">操作</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr><td colSpan={10} className="px-4 py-8 text-center text-gray-400">該当注文なし</td></tr>
              ) : filtered.map((o, i) => {
                const sc = STATUS_COLORS[o.status] || STATUS_COLORS["キャンセル"]
                const items = itemsByOrder.get(o.id) || []
                const open = openOrderIds.has(o.id)
                const ss = stockState(o.id)
                const biz = businessState(o.id)
                return (
                  <>
                    <tr key={o.id} data-testid={`order-row-${o.id}`} className={"border-b border-gray-100 " + (selectedOrderIds.has(o.id) ? "bg-blue-100" : i % 2 === 0 ? "" : "bg-gray-50/30")}>
                      <td className="px-2 py-1 text-center">
                        <input type="checkbox" checked={selectedOrderIds.has(o.id)} onChange={() => toggleSelect(o.id)} />
                      </td>
                      <td className="px-1 py-0.5">
                        <select value={o.status} onChange={(e) => updateStatus(o.id, e.target.value)} className="px-1.5 py-0.5 rounded text-[11px] font-bold border-0 cursor-pointer w-full" style={{ background: sc.bg, color: sc.color }}>
                          {STATUSES.map((s) => <option key={s}>{s}</option>)}
                        </select>
                      </td>
                      <td className="px-2 py-1 text-center">
                        <BizBadgeWithCount state={biz} shortCount={ss.short} />
                      </td>
                      <td className="px-2 py-1 text-center">
                        <SourceBadge source={o.source} />
                        {o.note?.includes("【医院修正】") && <ClinicEditBadge />}
                      </td>
                      <td className="px-2 py-1 font-mono text-[11px] text-gray-600">{o.delivery_number || o.id.slice(0, 8)}</td>
                      <td className="px-2 py-1 whitespace-nowrap" title={clinicById.get(o.clinic_id)?.name || ""}><ClinicName name={clinicById.get(o.clinic_id)?.name} badge={clinicById.get(o.clinic_id)?.badge_label} fallback="—" /></td>
                      <td className="px-2 py-1 text-[11px] text-gray-500">{renderOrderDate(o)}</td>
                      <td className="px-2 py-1 text-right text-[12px] font-bold">{fmtYen(o.total_price || 0)}</td>
                      <td className="px-2 py-1 text-[11px] text-gray-500 max-w-[140px]">
                        {o.note ? <span className="bg-slate-100 text-red-600 font-medium border border-slate-300 px-1.5 py-0.5 rounded text-[11px]" title={o.note}>{o.note.length > 20 ? o.note.slice(0, 20) + "…" : o.note}</span> : ""}
                      </td>
                      <td className="px-2 py-1 text-center whitespace-nowrap">
                        <button onClick={() => toggleOrderOpen(o.id)} className="text-[11px] px-1.5 py-0.5 rounded border border-gray-200 hover:bg-gray-50 mr-1">{open ? "−" : "+"}</button>
                        <Link href={`/admin/orders/${o.id}/edit?${fromQ}`}><button className="text-[11px] px-1.5 py-0.5 rounded border border-gray-200 hover:bg-gray-50 mr-1">編</button></Link>
                        {biz === "ready" && (
                          <Link href={`/admin/shipping?orders=${o.id}`}>
                            <button className="text-[11px] px-2 py-0.5 rounded bg-emerald-600 text-white font-bold hover:bg-emerald-700 mr-1" title="出荷準備画面で納品書発行">→納品</button>
                          </Link>
                        )}
                        {ss.short > 0 && (
                                  <Link href="/admin/receiving-from-po">
                                    <button className="text-[11px] px-1.5 py-0.5 rounded border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 mr-1" title="不足商品の入荷処理を行う">📦 入荷</button>
                                  </Link>
                                )}
                                <Link href={`/admin/deliveries/${o.id}`}><button className="text-[11px] px-1.5 py-0.5 rounded border border-purple-200 bg-purple-50 text-purple-700 hover:bg-purple-100 mr-1" title="LOT番号を入力して納品書に記載">LOT</button></Link>
                        <Link href={`/admin/orders/new?copy=${o.id}`}><button className="text-[11px] px-1.5 py-0.5 rounded border border-gray-200 hover:bg-blue-50 text-blue-700 mr-1" title="この注文を複製">📋</button></Link>
                        <Link href={`/admin/quotes/create?from_order=${o.id}`}><button className="text-[11px] px-1.5 py-0.5 rounded border border-indigo-200 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 mr-1" title="見積書発行">見積</button></Link>
                        {ss.short > 0 && (
                          <button
                            onClick={() => addToPool([o.id])}
                            className="text-[11px] px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100 mr-1"
                            title="不足分を発注プールに追加">プール</button>
                        )}
                        {!["納品済み", "納品済"].includes(o.status) && (
                          <button onClick={() => deleteOrder(o.id, o.delivery_number)} className="text-[11px] px-1.5 py-0.5 rounded border border-red-200 bg-red-50 text-red-700 hover:bg-red-100" title="この注文を削除">🗑</button>
                        )}
                      </td>
                    </tr>
                    {open && (
                      <tr key={o.id + "-d"} className="bg-yellow-50">
                        <td colSpan={9} className="px-4 py-2">
                          {items.length === 0 ? <p className="text-[11px] text-gray-400">明細なし</p> : (() => {
                            const receivableItems = items
                              .map(it => {
                                const p = it.product_id ? productById.get(it.product_id) : null
                                const stock = Number(p?.stock || 0)
                                const qty = Number(it.quantity || 0)
                                const need = receiveNeedFor(it, stock)  // 在庫が足りない行は不足数、在庫を使わず発注した行は発注数
                                const deliveredSoFar = receivedOf(it)
                                const enough = stock >= remainingNeed(it)
                                const delivered = deliveredSoFar >= need
                                return { it, enough, delivered, need, qty: Math.max(0, need - deliveredSoFar) }
                              })
                              .filter(x => x.need > 0 && !x.delivered)
                            const selectedInOrder = receivableItems.filter(x => receiveSelectedIds.has(x.it.id))
                            return (
                            <div className="overflow-x-auto">
                            {receivableItems.length > 0 && (
                              <div className="flex items-center gap-2 mb-1">
                                <button
                                  onClick={() => bulkReceiveItems(selectedInOrder.map(x => ({ id: x.it.id, productId: x.it.product_id, productName: x.it.product_name || "(不明)", qty: Number(receiveQtyFor(x.it.id, x.qty)), max: x.qty })))}
                                  disabled={selectedInOrder.length === 0 || receivingItemId === "__bulk__"}
                                  className="text-[11px] px-2 py-1 rounded border border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:opacity-40 font-bold">
                                  {receivingItemId === "__bulk__" ? "処理中…" : `☑ 選択した商品を一括入荷（${selectedInOrder.length}）`}
                                </button>
                              </div>
                            )}
                            {(() => {
                      if (["納品済み", "納品済", "キャンセル"].includes(o.status)) return null
                      const shipCand = items.filter(it => it.product_id && Number(productById.get(it.product_id)?.stock || 0) >= remainingNeed(it))
                      if (shipCand.length === 0) return null
                      const shipIds = items.filter(it => shipSelectedIds.has(it.id) && shipCand.some(c => c.id === it.id)).map(it => it.id)
                      return (
                        <div className="flex items-center gap-2 mb-1">
                          <button onClick={() => shipSelectedItems(o.id, shipIds)} disabled={shipIds.length === 0 || shipBusy}
                            className="text-[11px] px-2 py-1 rounded border border-blue-300 bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:opacity-40 font-bold"
                            title="チェックを付けた商品だけ、別の注文に分けて、納品書を作ります。残りは、この注文に残ります">
                            {shipBusy ? "処理中…" : `📄 選択した商品だけ納品書を作る（${shipIds.length}）`}
                          </button>
                          <span className="text-[11px] text-gray-500">在庫が「OK」の商品の、左のチェックを付けてください</span>
                        </div>
                      )
                    })()}
                    <table className="w-full text-[11px]" style={{ minWidth: 640 }}>
                              <thead className="text-[12px] text-gray-500">
                                <tr>
                                  <th className="text-left px-1 py-0.5 w-16">在庫</th>
                                  <th className="text-left px-1 py-0.5">商品名</th>
                                  <th className="text-right px-1 py-0.5 w-12">数量</th>
                                  <th className="text-right px-1 py-0.5 w-20">仕入</th>
                                  <th className="text-right px-1 py-0.5 w-20">定価</th>
                                  <th className="text-right px-1 py-0.5 w-24">販売価格</th>
                                  <th className="text-right px-1 py-0.5 w-20">粗利</th>
                                  <th className="text-right px-1 py-0.5 w-14">粗利%</th>
                                  <th className="text-right px-1 py-0.5 w-24">小計</th>
                                  <th className="text-center px-1 py-0.5 w-20">入荷</th>
                                  <th className="text-center px-1 py-0.5 w-16">発注</th>
                                </tr>
                              </thead>
                              <tbody>
                              {items.map((it) => {
                                const p = it.product_id ? productById.get(it.product_id) : null
                                const stock = Number(p?.stock || 0)
                                const enough = stock >= remainingNeed(it)
                                const cost = Number(p?.cost || 0)
                                const listPrice = Number(p?.price || 0)
                                const sellPrice = Number(it.price || 0)
                                const qty = Number(it.quantity || 0)
                                const lineSubtotal = sellPrice * qty
                                const gross = sellPrice - cost
                                const grossRate = sellPrice > 0 ? Math.round(gross / sellPrice * 1000) / 10 : 0
                                return (
                                  <tr key={it.id} className="border-b border-gray-100">
                                    <td className="px-1 py-0.5">
                                      {enough && it.product_id && !["納品済み", "納品済", "キャンセル"].includes(o.status) && (
                  <input type="checkbox" className="mr-1 align-middle" checked={shipSelectedIds.has(it.id)} onChange={() => toggleShipSelect(it.id)} onClick={e => e.stopPropagation()} title="この商品だけ納品書を作る（在庫あり）" />
                )}
<span className={"text-[11px] font-bold px-1 py-0.5 rounded " + (enough ? "bg-emerald-100 text-emerald-700" : "bg-red-100 text-red-700")}>
                                        {enough ? "OK" : `0`}
                                      </span>
                                    </td>
                                    <td className="px-1 py-0.5 whitespace-nowrap">{it.product_name || "(不明)"}{it.lot_number && <span className="ml-1 text-sky-700">LOT:{it.lot_number}</span>}{it.note && <span className="ml-1 text-amber-700">※{it.note}</span>}{p?.manufacturer && <span className="text-gray-400 ml-1">［{p.manufacturer}］</span>}<ManagedBadge location={p?.location} />{flowTag(it, o)}</td>
                                    <td className="px-1 py-0.5 text-right tabular-nums">{canEditQty(o, it) ? <InlineNumber label="数量" value={qty} min={1} onSave={v => saveLine(o, it, { quantity: v })} /> : qty}</td>
                                    <td className="px-1 py-0.5 text-right tabular-nums text-gray-500">{fmtYen(cost)}</td>
                                    <td className="px-1 py-0.5 text-right tabular-nums text-gray-500">{fmtYen(listPrice)}</td>
                                    <td className="px-1 py-0.5 text-right tabular-nums font-bold">{canEditPrice(o) ? <InlineNumber label="販売価格" value={sellPrice} min={0} onSave={v => saveLine(o, it, { price: v })} /> : fmtYen(sellPrice)}</td>
                                    <td className={"px-1 py-0.5 text-right tabular-nums " + (gross >= 0 ? "text-gray-700" : "text-red-600 font-bold")}>{fmtYen(gross)}</td>
                                    <td className={"px-1 py-0.5 text-right tabular-nums " + (grossRate < 20 && cost > 0 ? "text-red-600 font-bold" : "text-gray-500")}>{cost > 0 ? `${grossRate}%` : "—"}</td>
                                    <td className="px-1 py-0.5 text-right tabular-nums font-bold">{fmtYen(lineSubtotal)}</td>
                                    <td className="px-1 py-0.5 text-center">
                                      {receiveNeedFor(it, stock) > 0 && receivedOf(it) >= receiveNeedFor(it, stock) ? (
                                        <div className="flex items-center gap-1 justify-center">
                                          <span className="text-[11px] text-emerald-700 font-bold">✅入荷済み</span>
                                          <button
                                            onClick={() => undoReceiveItem(it.id)}
                                            disabled={receivingItemId === it.id}
                                            className="text-[11px] px-1 py-0.5 rounded border border-gray-200 text-gray-500 hover:bg-gray-50 disabled:opacity-50"
                                            title="間違えて入荷済みにした場合、取り消す">取消</button>
                                        </div>
                                      ) : receiveNeedFor(it, stock) > 0 && (() => {
                                        const remaining = Math.max(0, receiveNeedFor(it, stock) - receivedOf(it))
                                        return (
                                        <div className="flex items-center gap-1 justify-center">
                                          <input type="checkbox"
                                            checked={receiveSelectedIds.has(it.id)}
                                            onChange={() => toggleReceiveSelect(it.id)}
                                            onClick={e => e.stopPropagation()}
                                            title="選択して一括入荷の対象にする" />
                                          <input type="number" min={1} max={remaining}
                                            value={receiveQtyFor(it.id, remaining)}
                                            onChange={e => setReceiveQtyByItem(prev => ({ ...prev, [it.id]: e.target.value }))}
                                            onClick={e => e.stopPropagation()}
                                            className="w-12 px-1 py-0.5 border border-gray-200 rounded text-[11px] text-right" />
                                          <button
                                            onClick={() => quickReceiveItem(it.id, it.product_id, it.product_name || "(不明)", remaining)}
                                            disabled={receivingItemId === it.id}
                                            className="text-[11px] px-1.5 py-0.5 rounded border border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 disabled:opacity-50"
                                            title="この商品だけその場で入荷する">
                                            {receivingItemId === it.id ? "…" : "＋入荷"}
                                          </button>
                                        </div>
                                        )
                                      })()}
                                    </td>
                                    <td className="px-1 py-0.5 text-center">
                                      {forcedItemIds.has(it.id) ? (
                                        <span className="text-[11px] font-bold text-teal-700" title="この明細は既に発注プールへ追加済みです。「プール追加」の自動追加とは重複しません。">✅ 発注済み</span>
                                      ) : (
                                        <button
                                          onClick={() => forceOrderItem(it.id, it.product_name || "(不明)", Number(it.quantity || 0))}
                                          disabled={forcingItemId === it.id}
                                          className="text-[11px] px-1.5 py-0.5 rounded border border-orange-300 bg-orange-50 text-orange-700 hover:bg-orange-100 disabled:opacity-50"
                                          title="数量を指定して発注プールへ追加する">
                                          {forcingItemId === it.id ? "…" : "強制発注"}
                                        </button>
                                      )}
                                    </td>
                                  </tr>
                                )
                              })}
                              </tbody>
                            </table>
                            </div>
                            )
                          })()}
                        </td>
                      </tr>
                    )}
                  </>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
      </GroupViewTabs>
      </div>

      {/* 仕入先未設定商品のフォールバック選択モーダル */}
      {fallbackPickerOrderIds && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"
          onClick={() => { setFallbackPickerOrderIds(null); setFallbackProducts([]); setSelectedFallbackKeys(new Set()); setSupplierSearch("") }}>
          <div className="bg-white rounded-lg w-full max-w-2xl max-h-[80vh] flex flex-col"
            onClick={e => e.stopPropagation()}>
            <div className="p-4 border-b border-gray-100">
              <h3 className="text-base font-bold text-gray-900">⚠️ 仕入先が未設定の商品</h3>
              <p className="text-xs text-gray-600 mt-1">
                以下 {fallbackProducts.length}品 の仕入先がマスタに登録されていません。<br />
                チェックした商品だけをまとめて選択中の仕入先に割り当てます（仕入先ごとにチェックを変えて複数回に分けられます）。
              </p>
            </div>
            <div className="flex-1 overflow-y-auto p-3">
              <div className="bg-gray-50 rounded p-2 mb-3 text-xs max-h-40 overflow-auto">
                <div className="flex justify-end gap-2 mb-1">
                  <button className="text-[11px] text-blue-600 underline" onClick={() => setSelectedFallbackKeys(new Set(fallbackProducts.map(fallbackKey)))}>全選択</button>
                  <button className="text-[11px] text-gray-500 underline" onClick={() => setSelectedFallbackKeys(new Set())}>全解除</button>
                </div>
                {fallbackProducts.map(p => {
                  const key = fallbackKey(p)
                  const checked = selectedFallbackKeys.has(key)
                  return (
                    <label key={key} className="py-0.5 flex items-center gap-2 border-b border-gray-100 last:border-0 cursor-pointer">
                      <input type="checkbox" checked={checked} onChange={() => {
                        setSelectedFallbackKeys(prev => {
                          const next = new Set(prev)
                          checked ? next.delete(key) : next.add(key)
                          return next
                        })
                      }} />
                      <span className="flex-1">{p.product_name}</span>
                      <span className="text-gray-500">×{p.quantity}</span>
                    </label>
                  )
                })}
              </div>
              <p className="text-[11px] text-gray-500 mb-2">{selectedFallbackKeys.size}/{fallbackProducts.length}品を選択中</p>

              {/* 検索 */}
              <div className="mb-2">
                <input
                  autoFocus
                  lang="ja"
                  value={supplierSearch}
                  onChange={(e) => setSupplierSearch(e.target.value)}
                  placeholder="仕入先名・メーカー名で検索（カナ/半角全角OK）"
                  className="w-full px-3 py-2 border border-gray-200 rounded text-sm"
                />
              </div>

              {(() => {
                // 検索キー正規化
                const searchKeyOf = (s: string) => {
                  const nfkc = String(s || "").normalize("NFKC").toLowerCase()
                  return nfkc.replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60))
                }
                const k = searchKeyOf(supplierSearch)
                // メイン仕入先（部分一致でピン留め）
                const PINNED = ["リンク", "バイオデント", "フォレストワン", "TP", "CI"]
                const isPinned = (name: string) => PINNED.some(p => name.includes(p))
                const filtered = !k ? allSuppliers : allSuppliers.filter(s => searchKeyOf(s.name).includes(k))
                const pinned = filtered.filter(s => isPinned(s.name))
                const others = filtered.filter(s => !isPinned(s.name))
                const onClick = async (sId: string, sName: string) => {
                  const selected = fallbackProducts.filter(p => selectedFallbackKeys.has(fallbackKey(p)))
                  if (selected.length === 0) { alert("商品を1つ以上選択してください"); return }
                  const r = await addItemsToPool(new Map([[sId, selected]]), new Map([[sId, sName]]))
                  if (!r.ok && r.errors.length > 0) { alert("一部失敗:\n" + r.errors.join("\n")) }
                  // 「仕入先未定」プールに二重で積まれている分を取り除く
                  await removeFromUnassignedPool(selected)
                  // 選んだ仕入先を、標準の仕入先として覚える（次回から、自動でこの仕入先になる。すでに標準がある商品は、変えない）
                  const remembered = await rememberDefaultSupplier(selected.map(p => p.product_id), sId)
                  const remaining = fallbackProducts.filter(p => !selectedFallbackKeys.has(fallbackKey(p)))
                  setFallbackProducts(remaining)
                  setSelectedFallbackKeys(new Set(remaining.map(fallbackKey)))
                  if (remaining.length === 0) {
                    setFallbackPickerOrderIds(null)
                    setSupplierSearch("")
                    if (confirm(`✅ ${sName} へ ${selected.length}品を発注プールに追加しました。${remembered > 0 ? `\n（${remembered}品は、次回から、この仕入先になります）` : ""}\n\n発注プール画面に移動しますか？`)) {
                      window.location.href = "/admin/purchase-orders/pool"
                    }
                  } else {
                    alert(`✅ ${sName} へ ${selected.length}品を追加しました。${remembered > 0 ? `\n（${remembered}品は、次回から、この仕入先になります）` : ""}\n残り ${remaining.length}品 の仕入先を選択してください。`)
                  }
                }
                const SupBtn = ({ s, highlight }: { s: { id: string; name: string }; highlight?: boolean }) => (
                  <button onClick={() => onClick(s.id, s.name)}
                    className={"text-left px-3 py-2 border rounded text-sm transition-colors " +
                      (highlight ? "border-emerald-300 bg-emerald-50 hover:bg-emerald-100 hover:border-emerald-400 font-bold"
                        : "border-gray-200 hover:bg-blue-50 hover:border-blue-300")}>
                    {highlight && "⭐ "}{s.name}
                  </button>
                )
                return (
                  <>
                    {pinned.length > 0 && (
                      <div className="mb-3">
                        <p className="text-[11px] text-emerald-700 font-bold mb-1">⭐ メイン仕入先</p>
                        <div className="grid grid-cols-2 gap-2">
                          {pinned.map(s => <SupBtn key={s.id} s={s} highlight />)}
                        </div>
                      </div>
                    )}
                    {others.length > 0 && (
                      <div>
                        {pinned.length > 0 && <p className="text-[11px] text-gray-500 mb-1">その他 {others.length}社</p>}
                        <div className="grid grid-cols-2 gap-2 max-h-72 overflow-auto">
                          {others.map(s => <SupBtn key={s.id} s={s} />)}
                        </div>
                      </div>
                    )}
                    {filtered.length === 0 && (
                      <p className="text-center text-gray-400 text-sm py-4">該当する仕入先なし</p>
                    )}
                  </>
                )
              })()}
            </div>
            <div className="p-3 border-t border-gray-100 flex items-center justify-between">
              <Link href="/admin/products" className="text-xs text-gray-500 underline">商品マスタで仕入先を設定する →</Link>
              <button onClick={() => { setFallbackPickerOrderIds(null); setFallbackProducts([]); setSelectedFallbackKeys(new Set()); setSupplierSearch("") }}
                className="text-xs text-gray-500 underline">スキップ</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
