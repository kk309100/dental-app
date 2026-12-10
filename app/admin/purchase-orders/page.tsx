"use client"

import { useEffect, useMemo, useState } from "react"
import { receiveAllPoRemaining, countPoRemaining } from "@/lib/po-receipt"
import { romajiAlt } from "@/lib/romaji"
import Link from "next/link"
import { supabase, fetchAllData } from "@/lib/supabase"
import { fmtYen, parseDbDate } from "@/lib/invoice"
import { GroupViewTabs, useGroupView, type GroupableRow } from "@/app/components/GroupViewTabs"

type PO = {
  id: string
  po_number: string | null
  supplier_id: string | null
  status: string
  ordered_at: string | null
  expected_at: string | null
  total_amount: number | null
  note: string | null
  sent_method: string | null
  sent_at: string | null
  created_at: string
  change_log?: string | null
}
type Supplier = { id: string; name: string }
type POItem = { id: string; purchase_order_id: string; product_name: string | null; quantity: number; unit_price: number | null; received_quantity?: number | null }

const STATUSES = ["下書き", "未送付", "発注済", "部分入荷", "入荷済", "取消"] as const
const STATUS_COLORS: Record<string, { bg: string; color: string }> = {
  "下書き": { bg: "#f3f4f6", color: "#6b7280" },
  "未送付": { bg: "#fef9c3", color: "#854d0e" },
  "発注済": { bg: "#dbeafe", color: "#1e40af" },
  "部分入荷": { bg: "#fef3c7", color: "#92400e" },
  "入荷済": { bg: "#dcfce7", color: "#15803d" },
  "取消": { bg: "#fee2e2", color: "#b91c1c" },
}

export default function PurchaseOrdersListPage() {
  const [pos, setPos] = useState<PO[]>([])
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [poItems, setPoItems] = useState<POItem[]>([])
  const [loading, setLoading] = useState(true)
  const [tableMissing, setTableMissing] = useState(false)
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<string>("all")
  const [supplierFilter, setSupplierFilter] = useState<string>("all")
  const [from, setFrom] = useState("")
  const [to, setTo] = useState("")
  const [sortBy, setSortBy] = useState<"date_desc" | "date_asc" | "amount_desc" | "amount_asc">("date_desc")
  const [selected, setSelected] = useState<Set<string>>(new Set())
  // 発注書の詳細を開いて戻っても、検索・絞り込み・並び順を保つ（タブを閉じるまで）
  useEffect(() => {
    try {
      const v = JSON.parse(sessionStorage.getItem("purchaseOrders.filters") || "null")
      if (v) { setSearch(v.search || ""); setStatusFilter(v.statusFilter || "all"); setSupplierFilter(v.supplierFilter || "all"); setFrom(v.from || ""); setTo(v.to || ""); if (v.sortBy) setSortBy(v.sortBy) }
    } catch { /* 無視 */ }
  }, [])
  useEffect(() => {
    try { sessionStorage.setItem("purchaseOrders.filters", JSON.stringify({ search, statusFilter, supplierFilter, from, to, sortBy })) } catch { /* 無視 */ }
  }, [search, statusFilter, supplierFilter, from, to, sortBy])
  const [groupView, setGroupView] = useGroupView()

  useEffect(() => { fetchData() }, [])

  async function fetchData() {
    setLoading(true)
    const { data: s } = await supabase.from("suppliers").select("id,name").order("name").limit(50000)
    setSuppliers((s as Supplier[]) || [])
    const { data: p, error } = await fetchAllData("purchase_orders", "*", (q: any) => q.order("created_at", { ascending: false }))
    if (error) { setTableMissing(true); setPos([]) }
    else setPos((p as PO[]) || [])
    // 商品別集計用に明細も取得（テーブル無い時はスキップ）
    try {
      const { data: items } = await fetchAllData("purchase_order_items", "id,purchase_order_id,product_name,quantity,unit_price,received_quantity")
      setPoItems((items as POItem[]) || [])
    } catch { setPoItems([]) }
    setLoading(false)
  }

  const supplierName = (id: string | null) => id ? suppliers.find(s => s.id === id)?.name || "(削除済み)" : "(未指定)"

  // 半角・全角・カナ・大文字小文字を統一して検索可能にする（商品名検索用）
  const norm = (v: string) => String(v || "").normalize("NFKC").toLowerCase().replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60))

  // 明細を発注書IDでグループ化
  const itemsByPo = useMemo(() => {
    const m = new Map<string, POItem[]>()
    poItems.forEach(it => {
      if (!m.has(it.purchase_order_id)) m.set(it.purchase_order_id, [])
      m.get(it.purchase_order_id)!.push(it)
    })
    return m
  }, [poItems])

  const filtered = useMemo(() => {
    const k = norm(search)
    const k2 = romajiAlt(search) ? norm(romajiAlt(search)!) : ""   // ローマ字入力でもカタカナ名を探せるように
    return pos.filter(p => {
      if (statusFilter === "active" && (p.status === "入荷済" || p.status === "取消")) return false
      if (statusFilter !== "active" && statusFilter !== "all" && p.status !== statusFilter) return false
      if (supplierFilter !== "all" && p.supplier_id !== supplierFilter) return false
      const dateStr = (p.ordered_at || p.created_at).slice(0, 10)
      if (from && dateStr < from) return false
      if (to && dateStr > to) return false
      if (!k) return true
      const target = norm(`${p.po_number || ""} ${supplierName(p.supplier_id)} ${p.note || ""}`)
      if (target.includes(k) || (!!k2 && target.includes(k2))) return true
      // 商品名でも検索できるようにする
      return (itemsByPo.get(p.id) || []).some(it => { const t = norm(it.product_name || ""); return t.includes(k) || (!!k2 && t.includes(k2)) })
    }).sort((a, b) => {
      const ad = a.ordered_at || a.created_at
      const bd = b.ordered_at || b.created_at
      if (sortBy === "date_desc") return bd.localeCompare(ad)
      if (sortBy === "date_asc") return ad.localeCompare(bd)
      if (sortBy === "amount_desc") return Number(b.total_amount || 0) - Number(a.total_amount || 0)
      if (sortBy === "amount_asc") return Number(a.total_amount || 0) - Number(b.total_amount || 0)
      return 0
    })
  }, [pos, statusFilter, supplierFilter, from, to, sortBy, search, suppliers, itemsByPo])

  // GroupViewTabs 用の行データ
  const groupRows: GroupableRow[] = useMemo(() => filtered.map(p => ({
    id: p.id,
    date: (p.ordered_at || p.created_at || "").slice(0, 10),
    party: supplierName(p.supplier_id),
    amount: Number(p.total_amount || 0),
    items: (itemsByPo.get(p.id) || []).map(it => ({
      name: it.product_name || "(不明)",
      quantity: Number(it.quantity || 0),
      price: Number(it.unit_price || 0),
    })),
  })), [filtered, itemsByPo, suppliers])

  // 選んだ発注書の、残りを、全部まとめて入荷する（「発注済」「部分入荷」の発注書だけ）
  const [bulkReceiving, setBulkReceiving] = useState(false)
  async function bulkReceive() {
    const targets = pos.filter(p => selected.has(p.id) && (p.status === "発注済" || p.status === "部分入荷"))
    if (targets.length === 0) { alert("入荷できる発注書（状態が「発注済」「部分入荷」）が、選ばれていません"); return }
    const c = await countPoRemaining(targets.map(p => p.id))
    if (c.lines === 0) { alert("選んだ発注書に、入荷していない商品は、ありません"); return }
    if (!confirm(`選んだ ${targets.length}件の発注書の、残り ${c.lines}行（合計 ${c.qty}個）を、すべて入荷します。在庫に加算されます。\n\nよろしいですか？`)) return
    setBulkReceiving(true)
    try {
      const errors: string[] = []
      let lines = 0, qty = 0
      for (const p of targets) { const r = await receiveAllPoRemaining(p.id); lines += r.lines; qty += r.qty; errors.push(...r.errors) }
      if (errors.length) alert("一部、入荷できませんでした:\n" + errors.slice(0, 10).join("\n"))
      else alert(`✅ ${lines}行（${qty}個）を入荷しました`)
      setSelected(new Set())
      await fetchData()
    } finally { setBulkReceiving(false) }
  }

  function toggleSel(id: string) {
    setSelected(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n })
  }
  function selectAll() { setSelected(new Set(filtered.map(p => p.id))) }
  function clearSel() { setSelected(new Set()) }
  function bulkPrint() {
    if (selected.size === 0) { alert("選択がありません"); return }
    const ids = Array.from(selected).join(",")
    window.open(`/admin/purchase-orders/print?ids=${ids}`, "_blank")
  }

  if (loading) return <p className="text-gray-400 text-center py-12">読み込み中…</p>

  if (tableMissing) {
    return (
      <div className="max-w-2xl mx-auto bg-amber-50 border border-amber-200 rounded-lg p-6 mt-12">
        <h1 style={{ fontSize: 20, fontWeight: 800, color: "#92400e" }} className="mb-2">📋 発注書管理（未セットアップ）</h1>        <p className="text-sm text-amber-800 mb-3">
          purchase_orders テーブルがまだ作成されていません。<br />
          Supabase Studio で <code className="bg-white px-1.5 py-0.5 rounded">db/migrations/2026-05-05_full_overhaul.sql</code> を実行してください。
        </p>
        <Link href="/admin/purchase-order" className="text-sm text-blue-600 underline">→ 既存の「発注（推奨発注リスト）」ページへ</Link>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h1 style={{ fontSize: 20, fontWeight: 800, color: "#111827" }}>
          発注書管理
          <span className="ml-2 text-xs font-normal text-gray-400">該当 {filtered.length}/全 {pos.length} 件</span>
        </h1>
        <div className="flex items-center gap-2">
          <Link href="/admin/purchase-easy" className="px-3 py-1.5 rounded text-sm font-bold text-emerald-700 border-2 border-emerald-600 bg-white hover:bg-emerald-50">かんたん画面にする</Link>
          <button onClick={bulkReceive}disabled={selected.size === 0 || bulkReceiving}
            className="px-3 py-1.5 bg-emerald-600 text-white text-sm font-bold rounded hover:bg-emerald-700 disabled:opacity-40"
            title="選んだ発注書の、残りを、全部まとめて入荷します（在庫に加算されます）">
            {bulkReceiving ? "入荷中…" : `📦 選択を一括入荷 (${selected.size})`}
          </button>
          <button onClick={bulkPrint} disabled={selected.size === 0}
            className="px-3 py-1.5 bg-gray-800 text-white text-sm font-bold rounded hover:bg-gray-700 disabled:opacity-40">
            🖨 選択を一括印刷 ({selected.size})
          </button>
          <Link href="/admin/purchase-orders/suggest"
            className="px-3 py-1.5 bg-blue-600 text-white text-sm font-bold rounded hover:bg-blue-700">
            🤖 在庫不足から自動作成
          </Link>
          <Link href="/admin/purchase-orders/new"
            className="px-3 py-1.5 bg-emerald-600 text-white text-sm font-bold rounded hover:bg-emerald-700">
            ＋ 新規発注書
          </Link>
        </div>
      </div>

      <div className="flex gap-1.5 items-center bg-gray-50 p-2 rounded-lg flex-wrap" style={{ border: "1px solid #e8eaed" }}>
        <input lang="ja" value={search} onChange={e => setSearch(e.target.value)} placeholder="発注書No・仕入先・備考・商品名で検索"
          className="flex-1 min-w-[180px] px-2.5 py-1.5 border border-gray-200 rounded text-sm bg-white" />
        <select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}
          className="px-2 py-1.5 border border-gray-200 rounded text-sm bg-white">
          <option value="active">未完了のみ</option>
          <option value="all">すべて</option>
          {STATUSES.map(s => <option key={s} value={s}>{s}</option>)}
        </select>
        <select value={supplierFilter} onChange={e => setSupplierFilter(e.target.value)}
          className="px-2 py-1.5 border border-gray-200 rounded text-sm bg-white max-w-[200px]">
          <option value="all">全仕入先</option>
          {suppliers.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="px-2 py-1.5 border border-gray-200 rounded text-sm bg-white" />
        <span className="text-xs text-gray-400">〜</span>
        <input type="date" value={to} onChange={e => setTo(e.target.value)} className="px-2 py-1.5 border border-gray-200 rounded text-sm bg-white" />
        <select value={sortBy} onChange={e => setSortBy(e.target.value as typeof sortBy)} className="px-2 py-1.5 border border-gray-200 rounded text-sm bg-white">
          <option value="date_desc">📅 新しい順</option>
          <option value="date_asc">📅 古い順</option>
          <option value="amount_desc">💰 金額大→小</option>
          <option value="amount_asc">💰 金額小→大</option>
        </select>
      </div>

      <GroupViewTabs value={groupView} onChange={setGroupView} rows={groupRows} partyLabel="仕入先">
      <div className="bg-white rounded overflow-auto" style={{ border: "1px solid #d0d0d0" }}>
        <table className="w-full text-xs">
          <thead className="bg-gray-100">
            <tr className="text-[12px] text-gray-700 font-bold border-b-2 border-gray-300">
              <th className="px-2 py-1.5 text-center w-8">
                <input type="checkbox" checked={filtered.length > 0 && selected.size === filtered.length} onChange={e => e.target.checked ? selectAll() : clearSel()} />
              </th>
              <th className="px-3 py-1.5 text-left w-32">発注書No</th>
              <th className="px-3 py-1.5 text-left">仕入先</th>
              <th className="px-2 py-1.5 text-center w-20">状態</th>
              <th className="px-2 py-1.5 text-center w-24">発注日</th>
              <th className="px-2 py-1.5 text-center w-24">納期予定</th>
              <th className="px-2 py-1.5 text-right w-28">金額</th>
              <th className="px-2 py-1.5 text-center w-24">送付方法</th>
              <th className="px-2 py-1.5 text-center w-36">操作</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr><td colSpan={9} className="px-4 py-6 text-center text-gray-400">該当なし</td></tr>
            ) : filtered.map(p => {
              const sc = STATUS_COLORS[p.status] || STATUS_COLORS["下書き"]
              const searchK = norm(search)
              const matchedItems = searchK ? (itemsByPo.get(p.id) || []).filter(it => norm(it.product_name || "").includes(searchK)) : []
              const matchedProduct = matchedItems[0] || null
              // 商品名で検索しているときは、発注書全体ではなく「その商品だけ」の入荷の状況を出す
              const lineQty = matchedItems.reduce((t, it) => t + Number(it.quantity || 0), 0)
              const lineRecv = matchedItems.reduce((t, it) => t + Number(it.received_quantity || 0), 0)
              const lineStatus = !matchedProduct || p.status === "取消" || p.status === "下書き" || p.status === "未送付" ? null
                : lineRecv <= 0 ? "未入荷" : lineRecv >= lineQty ? "入荷済" : "部分入荷"
              const lsc = lineStatus ? (STATUS_COLORS[lineStatus === "未入荷" ? "発注済" : lineStatus]) : null
              return (
                <tr key={p.id} className={"border-b border-gray-100 hover:bg-blue-50/40 " + (selected.has(p.id) ? "bg-blue-100" : "")}>
                  <td className="px-2 py-1.5 text-center"><input type="checkbox" checked={selected.has(p.id)} onChange={() => toggleSel(p.id)} /></td>
                  <td className="px-3 py-1.5 font-mono text-[12px] text-gray-700">{p.po_number || p.id.slice(0, 8)}</td>
                  <td className="px-3 py-1.5">
                    {supplierName(p.supplier_id)}
                    {matchedProduct && <div className="text-[11px] text-blue-600 mt-0.5">🔍 {matchedProduct.product_name}</div>}
                  </td>
                  <td className="px-2 py-1.5 text-center">
                    {p.change_log && <div className="text-[11px] font-bold mb-0.5" style={{ color: "#b45309" }} title={p.change_log}>⚠ 変更あり（要連絡）</div>}
                    {lineStatus && lsc ? (
                      <>
                        <span className="text-[12px] font-bold px-2 py-0.5 rounded" style={{ background: lsc.bg, color: lsc.color }}>{lineStatus}</span>
                        <div className="text-[11px] text-gray-600 mt-0.5 tabular-nums">この商品 {lineRecv}/{lineQty}</div>
                        <div className="text-[10px] text-gray-400">発注書: {p.status}</div>
                      </>
                    ) : (
                      <span className="text-[12px] font-bold px-2 py-0.5 rounded" style={{ background: sc.bg, color: sc.color }}>{p.status}</span>
                    )}
                  </td>
                  <td className="px-2 py-1.5 text-center text-[12px] text-gray-600">
                    {p.ordered_at ? parseDbDate(p.ordered_at).toLocaleDateString("ja-JP") : "—"}
                  </td>
                  <td className="px-2 py-1.5 text-center text-[12px] text-gray-600">
                    {p.expected_at ? parseDbDate(p.expected_at).toLocaleDateString("ja-JP") : "—"}
                  </td>
                  <td className="px-2 py-1.5 text-right tabular-nums font-bold">{fmtYen(p.total_amount || 0)}</td>
                  <td className="px-2 py-1.5 text-center text-[12px]">
                    {p.sent_method
                      ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-bold"
                          style={{ background: p.sent_method === "FAX" ? "#dbeafe" : "#dcfce7", color: p.sent_method === "FAX" ? "#1e40af" : "#15803d" }}
                          title={p.sent_at ? parseDbDate(p.sent_at).toLocaleString("ja-JP") : ""}>
                          {p.sent_method === "FAX" ? "📠" : "✉"} {p.sent_method}済
                        </span>
                      )
                      : <span className="text-gray-400">— 未送付</span>}
                  </td>
                  <td className="px-2 py-1.5 text-center whitespace-nowrap">
                    {(p.status === "発注済" || p.status === "部分入荷") && (
                      <Link href={`/admin/purchase-orders/${p.id}`} className="text-[12px] px-2 py-2 mr-1 rounded bg-emerald-600 text-white font-bold hover:bg-emerald-700" title="この発注書の入荷処理を行う">📦 入荷処理</Link>
                    )}
                    <Link href={`/admin/purchase-orders/${p.id}`} className="text-[12px] px-3 py-2 border border-gray-200 rounded hover:bg-gray-50">開く</Link>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      </GroupViewTabs>
    </div>
  )
}
