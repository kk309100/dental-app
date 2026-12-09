// 発注プール（仕入先別の下書き発注書）
//
// 業務フロー:
//   1. 各医院から注文が来る → 商品ごとに仕入先が違う
//   2. 注文の「→発注」ボタンで、不足商品を「仕入先別の下書き発注書」にプール
//   3. 同じ仕入先に既存の下書きがあれば追記、なければ新規作成
//   4. 半日 or 1日溜めた後、プール画面で「✓発注確定」→ 下書き→発注済 に変更
//
// 既存の purchase_orders.status="下書き" を「プール」として活用
// 各明細の note に「[医院名] from 注文ID」を記録 → 医院納品先の追跡用

import { deletePoLogged } from "@/lib/po-delete-log"
import { isStockOrderClinic } from "@/lib/stock-order-clinic"
import { logOp } from "@/lib/op-log"
import { supabase, fetchAll, fetchAllData } from "@/lib/supabase"

export type PoolItem = {
  product_id: string | null
  product_name: string
  quantity: number
  unit_price: number
  source_order_id: string
  source_order_item_id?: string
  source_clinic_name: string
  source_clinic_id: string | null
}

export type PoolResult = {
  ok: boolean
  pos: { supplier_id: string; supplier_name: string; po_id: string; added_items: number }[]
  errors: string[]
}

/**
 * 商品リストを仕入先別に振り分けてプール（下書き発注書）に追加
 *
 * @param items 追加する商品リスト（仕入先IDが items[i].supplier_id_override で指定されてる前提）
 * @param itemsBySupplier { supplierId: PoolItem[] } の形で渡す
 */
export async function addItemsToPool(
  itemsBySupplier: Map<string, PoolItem[]>,
  suppliersInfo: Map<string, string>,  // supplier_id → name
  sourceLabel: string = "注文",  // note に記録する接頭辞（「注文」or「見積」）
): Promise<PoolResult> {
  const result: PoolResult = { ok: true, pos: [], errors: [] }

  for (const [supplierId, items] of itemsBySupplier.entries()) {
    if (items.length === 0) continue
    // "" = 仕入先未定（あとで発注プール画面から割り当てる）
    const isUnassigned = !supplierId

    try {
      // 1. その仕入先の「下書き」発注書を探す（既存があれば追記）
      let existingQuery = supabase
        .from("purchase_orders")
        .select("id,total_amount")
        .eq("status", "下書き")
        .order("created_at", { ascending: false })
        .limit(1)
      existingQuery = isUnassigned ? existingQuery.is("supplier_id", null) : existingQuery.eq("supplier_id", supplierId)
      const { data: existing } = await existingQuery

      let poId: string
      let existingTotal = 0
      const supplierName = isUnassigned ? "仕入先未定" : (suppliersInfo.get(supplierId) || "(仕入先)")

      if (existing && existing.length > 0) {
        poId = existing[0].id
        existingTotal = Number(existing[0].total_amount || 0)
      } else {
        // 新規 下書き 発注書 作成
        const now = new Date()
        const stamp = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}`
        const rand = Math.floor(Math.random() * 9000) + 1000
        const poNumber = `POOL-${stamp}-${rand}`

        const { data: newPo, error: e1 } = await supabase
          .from("purchase_orders")
          .insert({
            po_number: poNumber,
            supplier_id: isUnassigned ? null : supplierId,
            status: "下書き",
            total_amount: 0,
            note: isUnassigned ? "発注プール（仕入先未定・要設定）" : "発注プール（医院注文から集約）",
          })
          .select()
          .single()
        if (e1 || !newPo) {
          result.errors.push(`${supplierName}: PO作成失敗 ${e1?.message || ""}`)
          continue
        }
        poId = newPo.id
      }

      // 2. 明細を追加（同じ商品でも別行として追加 = どの注文から来たか追跡可能）
      const itemRows = items.map(it => ({
        purchase_order_id: poId,
        product_id: it.product_id,
        product_name: it.product_name,
        quantity: it.quantity,
        unit_price: it.unit_price,
        received_quantity: 0,
        source_order_item_id: sourceLabel === "注文" && it.source_order_item_id ? it.source_order_item_id : null,
        note: `[${it.source_clinic_name}] ${sourceLabel} ${it.source_order_id.slice(0, 8)}`
          + (it.source_order_item_id ? ` 明細${it.source_order_item_id.slice(0, 8)}` : ""),
      }))
      const { error: e2 } = await supabase
        .from("purchase_order_items")
        .insert(itemRows)
      if (e2) {
        result.errors.push(`${supplierName}: 明細追加失敗 ${e2.message}`)
        continue
      }

      // 3. PO の total_amount 更新
      const addedTotal = items.reduce((s, it) => s + it.quantity * it.unit_price, 0)
      await supabase
        .from("purchase_orders")
        .update({ total_amount: existingTotal + addedTotal })
        .eq("id", poId)

      result.pos.push({
        supplier_id: supplierId,
        supplier_name: supplierName,
        po_id: poId,
        added_items: items.length,
      })
    } catch (e) {
      result.errors.push(`${suppliersInfo.get(supplierId) || supplierId}: ${(e as Error).message}`)
    }
  }

  if (result.errors.length > 0) result.ok = false
  await logOp("発注プールに追加", { entity: "purchase_order", detail: {
    ok: result.ok, errors: result.errors,
    items: Array.from(itemsBySupplier.values()).flat().map(it => ({ name: it.product_name, qty: it.quantity, order: it.source_order_id.slice(0, 8), item: it.source_order_item_id?.slice(0, 8) })),
  } })
  return result
}

/**
 * 仕入先を選んだ商品に、その仕入先を「標準の仕入先」として覚える。次回から、発注プールに入るとき、自動でこの仕入先になる。
 * すでに標準の仕入先がある商品は、変えない（空の商品だけ）。商品に結びついていない行（手入力）は、覚えられない。
 */
export async function rememberDefaultSupplier(productIds: (string | null | undefined)[], supplierId: string): Promise<number> {
  const ids = Array.from(new Set(productIds.filter(Boolean) as string[]))
  if (!supplierId || ids.length === 0) return 0
  const { data } = await supabase.from("products").update({ default_supplier_id: supplierId }).in("id", ids).is("default_supplier_id", null).select("id")
  return (data || []).length
}

/**
 * 注文1件 or 複数件から、不足商品を仕入先別にプールに追加するヘルパ
 *
 * @param orderIds 対象注文ID
 * @param fallbackSupplierId 仕入先未設定の商品をここに振る（オプション）
 */
export async function poolFromOrders(
  orderIds: string[],
  fallbackSupplierId?: string,
  excludeOrderItemIds?: Set<string>,
  ignoreStock = false,   // true: 在庫を見ずに、注文数をそのまま発注する（歯式図の注文）
): Promise<PoolResult & { skippedNoSupplier: number; skippedNoShortage: number; productsNeedingSupplier: PoolItem[] }> {
  // 1. データ取得
  // products は件数が多い（1万件超）ため、Supabase既定の1000件上限に引っかからないよう fetchAll でページング取得する
  const [oRes, oiRes, products, sRes, srRes, cRes, poItemsRes, posRes] = await Promise.all([
    supabase.from("orders").select("id,clinic_id").in("id", orderIds),
    fetchAllData("order_items", "id,order_id,product_id,quantity,product_name,price,stock_deducted", (q: any) => q.in("order_id", orderIds)),
    fetchAll("products", "id,name,stock,cost,default_supplier_id"),
    supabase.from("suppliers").select("id,name").limit(50000),
    // 過去仕入履歴（最新優先で仕入先決定）
    // 入荷記録は1000件を超えるため全件取得する（新しい順。同時刻の並びが安定するよう id でも並べる）
    fetchAll("stock_receipts", "id,product_id,supplier_id,unit_price,created_at", (q: any) => q.order("created_at", { ascending: false }).order("id", { ascending: true })).then((data: any[]) => ({ data })),
    supabase.from("clinics").select("id,name,clinic_code").limit(50000),
    // 既に発注プールへ追加済みの明細を検出するため（ページ再読み込み後の二重追加防止）
    fetchAllData("purchase_order_items", "id,note,purchase_order_id", (q: any) => q.not("note", "is", null)),
    fetchAllData("purchase_orders", "id,status"),
  ])

  const orders = oRes.data || []
  const orderItems = oiRes.data || []
  const suppliers = sRes.data || []
  const stockReceipts = srRes.data || []
  const clinics = cRes.data || []

  // 既にプール済みの明細（note内の「明細xxxxxxxx」= order_item.id 先頭8桁）を、取消済み発注書を除いて集計
  const cancelledPoIds = new Set((posRes.data || []).filter((p: any) => p.status === "取消").map((p: any) => p.id))
  const alreadyPooledItemPrefixes = new Set<string>()
  for (const it of poItemsRes.data || []) {
    if (cancelledPoIds.has((it as any).purchase_order_id)) continue
    const m = String((it as any).note || "").match(/明細([0-9a-f]{8})/i)
    if (m) alreadyPooledItemPrefixes.add(m[1])
  }

  const productById = new Map(products.map((p: any) => [p.id, p]))
  const supplierById = new Map<string, string>(suppliers.map((s: any) => [s.id, s.name]))
  const clinicById = new Map(clinics.map((c: any) => [c.id, c.name]))
  const clinicRowById = new Map(clinics.map((c: any) => [c.id, c]))
  const orderById = new Map(orders.map((o: any) => [o.id, o]))

  // 商品ごとの「最新の仕入先」を計算
  const lastSupplierByProduct = new Map<string, { supplierId: string; unitPrice: number | null }>()
  for (const r of stockReceipts as any[]) {
    if (!r.product_id || !r.supplier_id) continue
    if (!lastSupplierByProduct.has(r.product_id)) {
      lastSupplierByProduct.set(r.product_id, { supplierId: r.supplier_id, unitPrice: r.unit_price })
    }
  }

  // 2. 不足商品を仕入先別にグルーピング
  const itemsBySupplier = new Map<string, PoolItem[]>()
  let skippedNoSupplier = 0
  let skippedNoShortage = 0
  const productsNeedingSupplier: PoolItem[] = []

  for (const oi of orderItems as any[]) {
    // 既に「強制発注」等で個別に手当て済みの明細は、自動の不足分追加では二重に積まない
    // （今回の画面操作分に加え、ページ再読み込みをまたいでDB上に既にある分も含めて判定）
    if (excludeOrderItemIds?.has(oi.id) || alreadyPooledItemPrefixes.has(String(oi.id).slice(0, 8))) { skippedNoShortage++; continue }
    // 商品マスタと紐付いていない「手入力商品」（product_id が無い）は、
    // 在庫チェックができない代わりに「注文数＝そのまま不足数」として仕入先未定プールへ入れる
    if (!oi.product_id) {
      const orderQty = Number(oi.quantity || 0)
      if (orderQty <= 0) { skippedNoShortage++; continue }
      const order = orderById.get(oi.order_id) as any
      const clinicName = order?.clinic_id ? (clinicById.get(order.clinic_id) || "(医院)") : "(医院)"
      const supplierId = fallbackSupplierId || ""
      const poolItem: PoolItem = {
        product_id: null,
        product_name: oi.product_name || "(商品名なし・手入力)",
        quantity: orderQty,
        unit_price: Number(oi.price || 0),
        source_order_id: oi.order_id,
        source_order_item_id: oi.id,
        source_clinic_name: clinicName,
        source_clinic_id: order?.clinic_id || null,
      }
      if (!supplierId) {
        skippedNoSupplier++
        productsNeedingSupplier.push(poolItem)
      }
      const list = itemsBySupplier.get(supplierId) || []
      list.push(poolItem)
      itemsBySupplier.set(supplierId, list)
      continue
    }

    const product = productById.get(oi.product_id) as any
    if (!product) { skippedNoShortage++; continue }
    const stock = Number(product.stock || 0)
    const orderQty = Number(oi.quantity || 0)
    // 在庫がマイナス（記録ズレ）でも、実際の在庫は0以下にならないため、注文数を超えて発注しない
    // 「※在庫分発注用」の医院の注文は、自社の在庫を補充するための発注なので、在庫を見ずに、注文数をそのまま発注する
    const stockOrderClinic = isStockOrderClinic(clinicRowById.get((orderById.get(oi.order_id) as any)?.clinic_id))
    // 受注処理で、すでに在庫から引いてある分は、不足ではない（在庫の数に、引いた後の数が出ているため）
    const alreadyDeducted = Math.min(Number(oi.stock_deducted || 0), orderQty)
    const shortBy = (stockOrderClinic || ignoreStock) ? orderQty : (orderQty - alreadyDeducted) - Math.max(0, stock)
    if (shortBy <= 0) { skippedNoShortage++; continue }

    // 仕入先決定: default_supplier_id > 過去履歴 > fallbackSupplierId
    // 見つからない場合も "" (仕入先未定) バケットとしてプールへ入れる（あとでプール画面から割り当て可能）
    const last = lastSupplierByProduct.get(oi.product_id)
    const supplierId = product.default_supplier_id || last?.supplierId || fallbackSupplierId || ""

    const order = orderById.get(oi.order_id) as any
    const clinicName = order?.clinic_id ? (clinicById.get(order.clinic_id) || "(医院)") : "(医院)"
    const unitPrice = last?.unitPrice ?? Number(product.cost || 0)
    const poolItem: PoolItem = {
      product_id: oi.product_id,
      product_name: product.name,
      quantity: shortBy,
      unit_price: unitPrice,
      source_order_id: oi.order_id,
      source_order_item_id: oi.id,
      source_clinic_name: clinicName,
      source_clinic_id: order?.clinic_id || null,
    }

    if (!supplierId) {
      skippedNoSupplier++
      productsNeedingSupplier.push(poolItem)
    }

    const list = itemsBySupplier.get(supplierId) || []
    list.push(poolItem)
    itemsBySupplier.set(supplierId, list)
  }

  // 3. プールに追加
  const result = await addItemsToPool(itemsBySupplier, supplierById)
  return { ...result, skippedNoSupplier, skippedNoShortage, productsNeedingSupplier }
}

/**
 * 在庫が足りている（＝通常のプール処理では対象外になる）商品でも、
 * 強制的に1明細だけ発注プールへ追加する。
 * 「在庫を持たず、注文が来るたびに毎回仕入れる」運用の医院向け。
 *
 * quantityOverride を指定すると、注文数量ではなくその数量で発注する
 * （通常の不足分自動追加は「不足分だけ」だが、まとめて多めに仕入れたい場合用）。
 */
export async function forceAddOrderItemToPool(
  orderItemId: string,
  fallbackSupplierId?: string,
  quantityOverride?: number,
  opts?: { allowDuplicate?: boolean },   // 同じ明細が、すでに発注書にあっても、追加の分として入れる（個数を増やしたとき）
): Promise<{ ok: boolean; error?: string; supplierName?: string; added?: number; already?: number }> {
  const { data: oi, error: oiErr } = await supabase
    .from("order_items")
    .select("id,order_id,product_id,product_name,quantity,price")
    .eq("id", orderItemId)
    .single()
  if (oiErr || !oi) return { ok: false, error: oiErr?.message || "明細が見つかりません" }

  // 既にこの明細が発注プールへ追加済みでないか確認する（ページ再読み込み後の二重クリックなどを防止）。
  // note に「明細xxxxxxxx」(この order_item.id 先頭8桁) を含む、まだ取消でない発注書明細を探す。
  const { data: dupItems } = await supabase
    .from("purchase_order_items")
    .select("id,quantity,received_quantity,purchase_order_id")
    .ilike("note", `%明細${oi.id.slice(0, 8)}%`)
  // 強制発注で、希望の数量に、すでに発注書に入っている分が足りないときは、足りない分だけを追加する
  // （例: 在庫を見て不足の3個だけが入っている明細に、10個で強制発注 → 残り7個を追加）
  let topUpQty: number | null = null
  let alreadyOrdered = 0
  if (!opts?.allowDuplicate && dupItems && dupItems.length > 0) {
    const poIds = Array.from(new Set(dupItems.map((d: any) => d.purchase_order_id)))
    const { data: pos } = await supabase.from("purchase_orders").select("id,status").in("id", poIds)
    const cancelledIds = new Set((pos || []).filter((p: any) => p.status === "取消").map((p: any) => p.id))
    const active = dupItems.filter((d: any) => !cancelledIds.has(d.purchase_order_id))
    if (active.length > 0) {
      alreadyOrdered = active.reduce((n: number, d: any) => n + Number(d.quantity || 0), 0)
      const want = quantityOverride != null ? Number(quantityOverride) : Number(oi.quantity || 0)
      if (alreadyOrdered >= want) {
        await logOp("強制発注（追加せず）", { entity: "order_item", id: oi.id, detail: { reason: "すでに発注書にあり", already: alreadyOrdered, want } })
      return { ok: false, error: `この明細は、すでに ${alreadyOrdered}個 発注書に入っています（希望の ${want}個 以上）。重複を避けるため追加をスキップしました。もっと発注したいときは、数量を増やして、もう一度、実行してください。` }
      }
      topUpQty = want - alreadyOrdered
    }
  }

  const { data: order } = await supabase.from("orders").select("id,clinic_id").eq("id", oi.order_id).single()
  const clinicName = order?.clinic_id
    ? (await supabase.from("clinics").select("name").eq("id", order.clinic_id).single()).data?.name || "(医院)"
    : "(医院)"

  let supplierId = fallbackSupplierId || ""
  let unitPrice = Number(oi.price || 0)
  if (oi.product_id) {
    const { data: product } = await supabase.from("products").select("default_supplier_id,cost").eq("id", oi.product_id).single()
    if (product?.default_supplier_id) supplierId = product.default_supplier_id
    else if (!supplierId) {
      const { data: last } = await supabase
        .from("stock_receipts").select("supplier_id,unit_price")
        .eq("product_id", oi.product_id).not("supplier_id", "is", null)
        .order("created_at", { ascending: false }).limit(1)
      if (last && last.length > 0) { supplierId = last[0].supplier_id; unitPrice = Number(last[0].unit_price ?? unitPrice) }
    }
    if (product?.cost && !unitPrice) unitPrice = Number(product.cost)
  }

  const item: PoolItem = {
    product_id: oi.product_id,
    product_name: oi.product_name || "(商品名なし)",
    quantity: topUpQty != null ? topUpQty : quantityOverride != null ? Number(quantityOverride) : Number(oi.quantity || 0),
    unit_price: unitPrice,
    source_order_id: oi.order_id,
    source_order_item_id: oi.id,
    source_clinic_name: clinicName,
    source_clinic_id: order?.clinic_id || null,
  }
  if (item.quantity <= 0) return { ok: false, error: "数量が0以下です" }

  const supplierName = supplierId
    ? (await supabase.from("suppliers").select("name").eq("id", supplierId).single()).data?.name || "(仕入先)"
    : "仕入先未定"
  const result = await addItemsToPool(new Map([[supplierId, [item]]]), new Map([[supplierId, supplierName]]))
  if (!result.ok) return { ok: false, error: result.errors.join(" / ") }
  await logOp("強制発注", { entity: "order_item", id: oi.id, detail: { name: item.product_name, qty: item.quantity, already: alreadyOrdered, supplier: supplierName } })
  return { ok: true, supplierName, added: item.quantity, already: alreadyOrdered }
}

/**
 * 見積書の明細1件を、発注プールへ追加する。
 * 見積から直接「これだけ発注したい」という場合に使う（注文を経由しない）。
 */
export async function forceAddQuoteItemToPool(
  quoteItemId: string,
  fallbackSupplierId?: string,
): Promise<{ ok: boolean; error?: string; supplierName?: string }> {
  const { data: qi, error: qiErr } = await supabase
    .from("quote_items")
    .select("id,quote_id,product_id,product_name,quantity,price")
    .eq("id", quoteItemId)
    .single()
  if (qiErr || !qi) return { ok: false, error: qiErr?.message || "明細が見つかりません" }

  const { data: quote } = await supabase.from("quotes").select("id,clinic_id").eq("id", qi.quote_id).single()
  const clinicName = quote?.clinic_id
    ? (await supabase.from("clinics").select("name").eq("id", quote.clinic_id).single()).data?.name || "(医院)"
    : "(医院)"

  let supplierId = fallbackSupplierId || ""
  let unitPrice = Number(qi.price || 0)
  if (qi.product_id) {
    const { data: product } = await supabase.from("products").select("default_supplier_id,cost").eq("id", qi.product_id).single()
    if (product?.default_supplier_id) supplierId = product.default_supplier_id
    else if (!supplierId) {
      const { data: last } = await supabase
        .from("stock_receipts").select("supplier_id,unit_price")
        .eq("product_id", qi.product_id).not("supplier_id", "is", null)
        .order("created_at", { ascending: false }).limit(1)
      if (last && last.length > 0) { supplierId = last[0].supplier_id; unitPrice = Number(last[0].unit_price ?? unitPrice) }
    }
    if (product?.cost && !unitPrice) unitPrice = Number(product.cost)
  }

  const item: PoolItem = {
    product_id: qi.product_id,
    product_name: qi.product_name || "(商品名なし)",
    quantity: Number(qi.quantity || 0),
    unit_price: unitPrice,
    source_order_id: qi.quote_id,
    source_clinic_name: clinicName,
    source_clinic_id: quote?.clinic_id || null,
  }
  if (item.quantity <= 0) return { ok: false, error: "数量が0以下です" }

  const supplierName = supplierId
    ? (await supabase.from("suppliers").select("name").eq("id", supplierId).single()).data?.name || "(仕入先)"
    : "仕入先未定"
  const result = await addItemsToPool(new Map([[supplierId, [item]]]), new Map([[supplierId, supplierName]]), "見積")
  if (!result.ok) return { ok: false, error: result.errors.join(" / ") }
  return { ok: true, supplierName }
}

/**
 * 「仕入先未定」の下書きプールから、指定した明細（重複分）を取り除く。
 * poolFromOrders は不足商品を仕入先未定バケットへも同時に積むため、
 * 後から個別に仕入先を割り当てた分はここで二重計上を解消する。
 */
export async function removeFromUnassignedPool(items: PoolItem[]): Promise<void> {
  if (items.length === 0) return
  const { data: pos } = await supabase
    .from("purchase_orders")
    .select("id,total_amount")
    .eq("status", "下書き")
    .is("supplier_id", null)
  if (!pos || pos.length === 0) return

  for (const po of pos as any[]) {
    const { data: rows } = await supabase.from("purchase_order_items").select("*").eq("purchase_order_id", po.id)
    if (!rows || rows.length === 0) continue
    const toDelete = (rows as any[]).filter(r =>
      items.some(it =>
        r.note && it.source_order_id && r.note.includes(String(it.source_order_id).slice(0, 8)) &&
        (it.product_id ? r.product_id === it.product_id : r.product_name === it.product_name)
      )
    )
    if (toDelete.length === 0) continue
    const removedTotal = toDelete.reduce((s, r) => s + Number(r.quantity || 0) * Number(r.unit_price || 0), 0)
    await supabase.from("purchase_order_items").delete().in("id", toDelete.map(r => r.id))
    if (toDelete.length >= rows.length) {
      await deletePoLogged(po.id, "発注プール(共通)")
    } else {
      await supabase.from("purchase_orders").update({ total_amount: Math.max(0, Number(po.total_amount || 0) - removedTotal) }).eq("id", po.id)
    }
  }
}

/**
 * 下書き状態の発注書を「未送付」に確定（プールへの追加は締め切るが、
 * まだ仕入先へは送っていない状態）
 *
 * 以前はここで status を直接「発注済」にしていたが、実際にFAX/メール等で
 * 送付する前から「発注済」と表示されてしまい、社内で「もう発注済みだから
 * 送らなくていい」と誤解されたり、仕入先から「発注が来ていない」と
 * 問い合わせが入る事故につながっていた。
 * 「発注済」は実際に送付した時点（sent_method が付いた時点）でのみ
 * 付けるようにし、それまでは「未送付」として区別する。
 */
export async function confirmPoolPO(poId: string, sentMethod?: string): Promise<{ ok: boolean; error?: string }> {
  const now = new Date().toISOString()
  const payload: Record<string, unknown> = { status: "未送付" }
  if (sentMethod) {
    payload.status = "発注済"
    payload.ordered_at = now
    payload.sent_method = sentMethod
    payload.sent_at = now
  }
  const { error } = await supabase
    .from("purchase_orders")
    .update(payload)
    .eq("id", poId)
  if (error) return { ok: false, error: error.message }
  return { ok: true }
}

/**
 * プール状態の発注書を破棄（明細含めて削除）
 */
export async function discardPoolPO(poId: string): Promise<{ ok: boolean; error?: string }> {
  await supabase.from("purchase_order_items").delete().eq("purchase_order_id", poId)
  const { error } = await deletePoLogged(poId, "発注プール(共通)")
  if (error) return { ok: false, error: error.message }
  return { ok: true }
}
