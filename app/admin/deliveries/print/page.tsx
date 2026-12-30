"use client"

import { Suspense, useEffect, useState } from "react"
import { useSearchParams } from "next/navigation"
import { supabase, fetchAll, fetchInChunks } from "@/lib/supabase"
import DeliveryNoteSheet from "@/app/components/DeliveryNoteSheet"
import { ensureReceiveTokens } from "@/lib/receive-slip"
import { sortByInputOrder } from "@/lib/order-item-sort"

type Order = { id: string; clinic_id: string; created_at: string; delivered_at: string | null; total_price: number; delivery_number: string | null; note: string | null }
type Item = { id: string; order_id: string; product_name: string | null; quantity: number; price: number; product_id: string | null; lot_number?: string | null }
type Clinic = { id: string; name: string; corporate_name: string | null; clinic_type: string | null; adress: string | null; phone: string | null }

export default function BulkPrintWrapper() {
  return (
    <Suspense fallback={<p>読み込み中…</p>}>
      <BulkPrint />
    </Suspense>
  )
}

// 半ページ（148.5mm）のうち、固定10行を表示（DeliveryNoteSheet の FIXED_ROWS と合わせる）
// QRコード読取対応のため行高さ18mm → 5行/ハーフページ
const ITEMS_PER_PAGE = 10

type Sheet = {
  order: Order
  items: Item[]       // このページに表示する商品
  allItems: Item[]    // 注文全体の商品（合計金額計算用）
  clinic: Clinic | null
  pageNum: number
  totalPages: number
  isLastSheet: boolean
}

function BulkPrint() {
  const sp = useSearchParams()
  const ids = (sp.get("ids") || "").split(",").filter(Boolean)
  const merge = sp.get("merge") === "1"  // 同一医院をまとめて1枚に
  const [orders, setOrders] = useState<Order[]>([])
  const [items, setItems] = useState<Item[]>([])
  const [clinics, setClinics] = useState<Clinic[]>([])
  const [barcodeMap, setBarcodeMap] = useState<Map<string, string>>(new Map())       // product_id → barcode
  const [tokenBySlip, setTokenBySlip] = useState<Map<string, string>>(new Map())   // 納品書ID → 受け取り確認のトークン
  const [barcodeByName, setBarcodeByName] = useState<Map<string, string>>(new Map()) // product_name → barcode

  useEffect(() => {
    if (ids.length === 0) return
    let cancelled = false
    let printTimer: ReturnType<typeof setTimeout> | null = null
    Promise.all([
      // まとめて印刷すると数百件のIDになり、URLが長すぎる／明細が1000件を超えるため、分割して全件取得する
      fetchInChunks("orders", "*", "id", ids),
      fetchInChunks("order_items", "id,order_id,product_name,quantity,price,product_id,lot_number,sort_no", "order_id", ids),
      supabase.from("clinics").select("*").limit(50000),
      fetchAll("products", "id,name,product_code,barcode", (q) => q.not("barcode", "is", null).neq("barcode", "")),
    ]).then(async ([o, i, c, p]) => {
      // 受け取り確認のQR（用意できなくても印刷は止めない）
      try {
        const tokens = await ensureReceiveTokens((o.data || []) as any[], merge)
        if (!cancelled) setTokenBySlip(tokens)
      } catch {}
      if (cancelled) return
      setOrders((o.data as Order[]) || [])
      setItems(sortByInputOrder((i.data as Item[]) || []))
      setClinics((c.data as Clinic[]) || [])
      const bm = new Map<string, string>()
      const bn = new Map<string, string>()
      ;(p as { id: string; name: string | null; product_code: string | null; barcode: string }[]).forEach(prod => {
        bm.set(prod.id, prod.barcode)
        if (prod.name) bn.set(prod.name.trim(), prod.barcode)
        if (prod.product_code) bn.set(prod.product_code.trim(), prod.barcode)
      })
      setBarcodeMap(bm)
      setBarcodeByName(bn)
      if ((o.data as { price_pending?: boolean }[] || []).some(x => x.price_pending)) return
      printTimer = setTimeout(() => { if (!cancelled) window.print() }, 800)
    })
    return () => {
      cancelled = true
      if (printTimer) clearTimeout(printTimer)
    }
  }, [ids.join(",")])

  if (orders.some(o => (o as { price_pending?: boolean }).price_pending)) return <p style={{ padding: 40, textAlign: "center", fontWeight: 700 }}>価格が未確定の納品書が含まれています。<a href="/admin/deliveries" style={{ textDecoration: "underline" }}>納品書管理</a>で、価格を確定してから印刷してください。</p>
  const clinicBy = new Map(clinics.map(c => [c.id, c]))
  // バーコードをアイテムに付与
  // product_id → barcode → 商品名先頭の商品コード → 商品名全体 の順にフォールバック
  const itemsWithBarcode = items.map(i => {
    let barcode: string | null = null
    if (i.product_id) barcode = barcodeMap.get(i.product_id) || null
    if (!barcode && i.product_name) {
      // 商品名から先頭の商品コード部分（スペース前）を抽出して検索
      const codePrefix = i.product_name.trim().split(/\s+/)[0]
      barcode = barcodeByName.get(codePrefix) || barcodeByName.get(i.product_name.trim()) || null
    }
    return { ...i, barcode }
  })
  const itemsByOrder = new Map<string, Item[]>()
  itemsWithBarcode.forEach(i => {
    if (!itemsByOrder.has(i.order_id)) itemsByOrder.set(i.order_id, [])
    itemsByOrder.get(i.order_id)!.push(i)
  })

  // 全シートを事前に計算（最後のシートを特定するため）
  const sheets: Sheet[] = []

  if (merge) {
    // 同一医院の注文をまとめて1枚の納品書に
    const groupsByClinic = new Map<string, Order[]>()
    orders.forEach(o => {
      // 納品書（受け取り確認の単位）が違うものは、別の紙にする
      const key = `${o.clinic_id}|${(o as { delivery_slip_id?: string | null }).delivery_slip_id || ""}`
      if (!groupsByClinic.has(key)) groupsByClinic.set(key, [])
      groupsByClinic.get(key)!.push(o)
    })
    groupsByClinic.forEach(groupOrders => {
      const cl = clinicBy.get(groupOrders[0].clinic_id) || null
      // 全注文の商品を結合
      const allItems = groupOrders.flatMap(o => itemsByOrder.get(o.id) || [])
      // 複数伝票番号を「・」でつなぐ
      const numbers = groupOrders.map(o => o.delivery_number || o.id.slice(0, 8)).join("・")
      // 代表注文（日付は最新のものを使用）
      const latestOrder = [...groupOrders].sort((a, b) =>
        (b.delivered_at || b.created_at).localeCompare(a.delivered_at || a.created_at)
      )[0]
      const mergedOrder: Order = { ...latestOrder, delivery_number: numbers }
      const chunks: Item[][] = []
      for (let i = 0; i < Math.max(1, allItems.length); i += ITEMS_PER_PAGE) {
        chunks.push(allItems.slice(i, i + ITEMS_PER_PAGE))
      }
      chunks.forEach((chunk, idx) => {
        sheets.push({
          order: mergedOrder,
          items: chunk,
          allItems,
          clinic: cl,
          pageNum: idx + 1,
          totalPages: chunks.length,
          isLastSheet: false,
        })
      })
    })
  } else {
    // 通常：注文ごとに1枚
    orders.forEach(o => {
      const allItems = itemsByOrder.get(o.id) || []
      const cl = clinicBy.get(o.clinic_id) || null
      const chunks: Item[][] = []
      for (let i = 0; i < Math.max(1, allItems.length); i += ITEMS_PER_PAGE) {
        chunks.push(allItems.slice(i, i + ITEMS_PER_PAGE))
      }
      chunks.forEach((chunk, idx) => {
        sheets.push({
          order: o,
          items: chunk,
          allItems,
          clinic: cl,
          pageNum: idx + 1,
          totalPages: chunks.length,
          isLastSheet: false,
        })
      })
    })
  }

  if (sheets.length > 0) {
    sheets[sheets.length - 1].isLastSheet = true
  }

  // merge時の医院数（バナー表示用）
  const clinicCount = merge
    ? new Set(orders.map(o => o.clinic_id)).size
    : orders.length

  return (
    <>
      <div className="no-print p-4 bg-yellow-50 border-b border-yellow-200 sticky top-0">
        <button onClick={() => window.print()} className="px-4 py-2 bg-gray-900 text-white text-sm rounded mr-2">🖨 印刷</button>
        <button onClick={() => window.close()} className="px-4 py-2 bg-gray-200 text-sm rounded">閉じる</button>
        <span className="ml-3 text-xs text-gray-700">
          {merge
            ? `${clinicCount}医院・${orders.length}注文 → ${sheets.length}枚の納品書（医院ごとにまとめ）`
            : `${orders.length}件の納品書（A4 1枚に得意先控+自社控）`}
        </span>
      </div>
      {sheets.map((s, i) => (
        <DeliveryNoteSheet
          key={i}
          order={s.order}
          items={s.items}
          allItems={s.allItems}
          clinic={s.clinic}
          pageNum={s.pageNum}
          totalPages={s.totalPages}
          isLastSheet={s.isLastSheet}
          receiveToken={tokenBySlip.get((s.order as { delivery_slip_id?: string | null }).delivery_slip_id || "")}
        />
      ))}
      <style jsx global>{`
        @media print {
          body { background: #fff !important; }
          .no-print { display: none !important; }
          @page { size: A4; margin: 0; }

          /* ナビ・ヘッダーを完全に非表示（!important 競合対策で visibility も指定） */
          .admin-layout-header,
          .mobile-bottom-nav,
          nav.mobile-bottom-nav,
          .mobile-spacer {
            display: none !important;
            visibility: hidden !important;
            height: 0 !important;
            overflow: hidden !important;
          }

          /* 納品書1枚 = A4 1ページに収める（最後のシートは改ページしない） */
          .delivery-page {
            break-after: page;
            page-break-after: always;
            overflow: hidden !important;
            height: 297mm !important;
          }
          .delivery-page-last {
            break-after: auto !important;
            page-break-after: auto !important;
          }

          /* 上（納品書）と下（納品書控え）をちょうど半分に */
          .delivery-half {
            height: 148.5mm !important;
            min-height: unset !important;
            overflow: hidden !important;
          }
          /* テーブル行を途中で切らない */
          .delivery-page table tr { break-inside: avoid; }
        }
        @media screen {
          body { background: #f3f4f6; }
          .delivery-page { box-shadow: 0 4px 12px rgba(0,0,0,0.08); margin-bottom: 20px !important; }
        }
      `}</style>
    </>
  )
}
