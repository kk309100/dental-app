"use client"

import { useEffect, useMemo, useState } from "react"
import { usePathname } from "next/navigation"
import ClinicSelect from "@/app/components/ClinicSelect"
import { romajiAlt } from "@/lib/romaji"
import Link from "next/link"
import { BulkDeliveryBar } from "@/app/admin/_components/BulkDeliveryBar"
import { PendingPrices } from "@/app/admin/_components/PendingPrices"
import { supabase, fetchAllData } from "@/lib/supabase"
import { fmtYen } from "@/lib/invoice"
import { downloadCSV, toCSV } from "@/lib/csv"
import { GroupViewTabs, useGroupView, type GroupableRow } from "@/app/components/GroupViewTabs"
import PaymentBadge from "@/app/components/PaymentBadge"

type Order = { id: string; clinic_id: string; status: string; created_at: string; delivered_at: string | null; total_price: number; delivery_number: string | null; sales_rep?: string | null; invoice_id: string | null }
type OrderItem = { id: string; order_id: string; product_name: string | null; quantity: number; price: number }
type Clinic = { id: string; name: string; corporate_name?: string | null; payment_method?: string | null }

export default function DeliveriesPage() {
  const fromPath = usePathname()
  const [orders, setOrders] = useState<Order[]>([])
  // 納品日の編集（一覧の日付を押すと、その場で直せる。保存しても、画面は読み込み直さない）
  const [dateEdit, setDateEdit] = useState<{ id: string; value: string } | null>(null)
  const [dateSaving, setDateSaving] = useState(false)
  async function saveDeliveryDate(o: Order) {
    if (!dateEdit || dateEdit.id !== o.id || !dateEdit.value) return
    const cur = (o.delivered_at || o.created_at).slice(0, 10)
    if (dateEdit.value === cur) { setDateEdit(null); return }
    if (o.invoice_id && !confirm("この納品書は、請求書に入っています。\n日付を変えると、請求の期間に影響することがあります。変更しますか？")) return
    setDateSaving(true)
    const iso = `${dateEdit.value}T12:00:00+09:00`
    const { error } = await supabase.from("orders").update({ delivered_at: iso }).eq("id", o.id)
    setDateSaving(false)
    if (error) { alert("日付の変更に失敗しました: " + error.message); return }
    setOrders(prev => prev.map(x => x.id === o.id ? { ...x, delivered_at: iso } : x))
    setDateEdit(null)
  }
  const [items, setItems] = useState<OrderItem[]>([])
  const [clinics, setClinics] = useState<Clinic[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState("")
  const [clinicFilter, setClinicFilter] = useState("all")
  const [from, setFrom] = useState("")
  const [to, setTo] = useState("")
  const [sortBy, setSortBy] = useState<"date_desc" | "date_asc" | "amount_desc" | "amount_asc">("date_desc")
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [groupView, setGroupView] = useGroupView()

  // 受け取り確認（納品書のQR）の状況。納品書ID → 受取日時・違いの内容
  const [receipts, setReceipts] = useState<Map<string, { received_at: string | null; receive_issue: string | null }>>(new Map())
  const [slipByOrder, setSlipByOrder] = useState<Map<string, string>>(new Map())
  async function loadReceipts() {
    const [os, sl] = await Promise.all([
      fetchAllData("orders", "id,delivery_slip_id", (q: any) => q.not("delivery_slip_id", "is", null)),
      fetchAllData("delivery_slips", "id,received_at,receive_issue"),
    ])
    setSlipByOrder(new Map(((os.data || []) as { id: string; delivery_slip_id: string }[]).map(x => [x.id, x.delivery_slip_id])))
    setReceipts(new Map(((sl.data || []) as { id: string; received_at: string | null; receive_issue: string | null }[]).map(x => [x.id, x])))
  }

  useEffect(() => { fetchData(); loadReceipts().catch(() => {}) }, [])

  const [bulkDone, setBulkDone] = useState(0)   // まとめて納品書を作ったら、数え直す
  async function fetchData() {
    setLoading(true)
    const [o, i, c] = await Promise.all([
      fetchAllData("orders", "id,clinic_id,status,created_at,delivered_at,total_price,delivery_number,sales_rep,invoice_id", (q: any) => q.in("status", ["納品済み", "納品済"]).order("delivered_at", { ascending: false })),
      fetchAllData("order_items", "id,order_id,product_name,quantity,price"),
      supabase.from("clinics").select("id,name,corporate_name,payment_method").limit(50000),
    ])
    setOrders((o.data as Order[]) || [])
    setItems((i.data as OrderItem[]) || [])
    setClinics((c.data as Clinic[]) || [])
    setLoading(false)
  }

  const clinicById = useMemo(() => new Map(clinics.map(c => [c.id, c])), [clinics])
  const itemsByOrder = useMemo(() => {
    const m = new Map<string, OrderItem[]>()
    items.forEach(it => { if (!m.has(it.order_id)) m.set(it.order_id, []); m.get(it.order_id)!.push(it) })
    return m
  }, [items])

  const norm = (v: string) => String(v || "").toLowerCase().normalize("NFKC")

  const filtered = useMemo(() => {
    const k = norm(search)
    const k2 = romajiAlt(search) ? norm(romajiAlt(search)!) : ""   // ローマ字入力でもカタカナ名を探せるように
    return orders
      .filter(o => {
        const cl = clinicById.get(o.clinic_id)
        const dateStr = (o.delivered_at || o.created_at).slice(0, 10)
        if (from && dateStr < from) return false
        if (to && dateStr > to) return false
        if (clinicFilter !== "all" && o.clinic_id !== clinicFilter) return false
        if (!k) return true
        const target = norm(`${o.delivery_number || ""} ${cl?.name || ""}`)
        return target.includes(k) || (!!k2 && target.includes(k2))
      })
      .sort((a, b) => {
        const ad = a.delivered_at || a.created_at
        const bd = b.delivered_at || b.created_at
        if (sortBy === "date_desc") return bd.localeCompare(ad)
        if (sortBy === "date_asc") return ad.localeCompare(bd)
        if (sortBy === "amount_desc") return Number(b.total_price) - Number(a.total_price)
        if (sortBy === "amount_asc") return Number(a.total_price) - Number(b.total_price)
        return 0
      })
  }, [orders, clinicById, search, clinicFilter, from, to, sortBy])

  const totalAmount = useMemo(() => filtered.reduce((s, o) => s + Number(o.total_price || 0), 0), [filtered])

  // GroupViewTabs 用の行データ
  const groupRows: GroupableRow[] = useMemo(() => filtered.map(o => ({
    id: o.id,
    date: ((o.delivered_at || o.created_at) || "").slice(0, 10),
    party: clinicById.get(o.clinic_id)?.name || "(医院不明)",
    amount: Number(o.total_price || 0),
    ref: o.delivery_number || o.id.slice(0, 8),
    items: (itemsByOrder.get(o.id) || []).map(it => ({
      name: it.product_name || "(不明)",
      quantity: Number(it.quantity || 0),
      price: Number(it.price || 0),
    })),
  })), [filtered, clinicById, itemsByOrder])

  function toggleSel(id: string) {
    setSelected(prev => {
      const n = new Set(prev)
      if (n.has(id)) n.delete(id); else n.add(id)
      return n
    })
  }

  function selectAll() { setSelected(new Set(filtered.map(o => o.id))) }
  function clearSel() { setSelected(new Set()) }

  const [mergeByClinic, setMergeByClinic] = useState(false)
  function bulkPrint() {
    if (selected.size === 0) { alert("選択がありません"); return }
    const ids = Array.from(selected).join(",")
    const mergeParam = mergeByClinic ? "&merge=1" : ""
    window.open(`/admin/deliveries/print?ids=${ids}${mergeParam}`, "_blank")
  }

  function exportCSV() {
    const csv = toCSV(
      filtered.map(o => ({
        納品日: (o.delivered_at || o.created_at).slice(0, 10),
        納品書No: o.delivery_number || "",
        医院: clinicById.get(o.clinic_id)?.name || "",
        商品数: itemsByOrder.get(o.id)?.length || 0,
        金額: o.total_price,
        担当: o.sales_rep || "",
        請求書化: o.invoice_id ? "○" : "",
      })),
      ["納品日", "納品書No", "医院", "商品数", "金額", "担当", "請求書化"]
    )
    downloadCSV(`納品書一覧_${new Date().toISOString().slice(0, 10)}.csv`, csv)
  }

  if (loading) return <p className="text-gray-400 text-center py-12">読み込み中…</p>

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h1 className="text-lg font-bold text-gray-900" style={{ fontSize: 20, fontWeight: 800, color: "#111827", margin: 0 }}>
          📄 納品書一覧
          <span className="ml-2 text-xs font-normal text-gray-400">納品済み {filtered.length}/全{orders.length}件 ・ 合計 {fmtYen(totalAmount)}</span>
        </h1>
        <div className="flex items-center gap-2">
          <Link href="/admin/shipping"
            className="px-3 py-2 bg-emerald-600 text-white text-sm font-bold rounded hover:bg-emerald-700">
            ＋ 出荷準備（在庫減算→納品書発行）
          </Link>
          <Link href={`/admin/orders/new?mode=paper&from=${encodeURIComponent(fromPath)}`}
            className="px-3 py-2 bg-amber-100 text-amber-800 text-sm font-bold rounded hover:bg-amber-200"
            title="紙・電話で受けてデントハブに未入力だった注文を登録し、その場で納品書を発行します">
            📝 紙注文の納品書を作成
          </Link>
          <button onClick={exportCSV} className="px-3 py-2 bg-white border border-gray-200 rounded text-sm hover:bg-gray-50">📤 CSV</button>
          <label className="flex items-center gap-1.5 text-xs text-gray-600 px-2" title="同じ医院への複数の納品書を1枚にまとめて印刷します（紙の節約）">
            <input type="checkbox" checked={mergeByClinic} onChange={e => setMergeByClinic(e.target.checked)} />
            医院ごとにまとめる
          </label>
          <button onClick={bulkPrint} disabled={selected.size === 0} className="px-3 py-2 bg-blue-600 text-white text-sm font-bold rounded hover:bg-blue-700 disabled:opacity-50">
            🖨 選択を一括印刷 ({selected.size})
          </button>
        </div>
      </div>

      <BulkDeliveryBar refreshKey={bulkDone} onDone={() => { setBulkDone(n => n + 1); fetchData() }} />
      <PendingPrices key={bulkDone} onConfirmed={() => fetchData()} />

      {/* フィルタ */}
      <div className="flex gap-1.5 items-center bg-gray-50 p-2 rounded-lg flex-wrap" style={{ border: "1px solid #e8eaed" }}>
        <input lang="ja" value={search} onChange={e => setSearch(e.target.value)} placeholder="納品書No・医院で検索"
          className="flex-1 min-w-[180px] px-2.5 py-1.5 border border-gray-200 rounded text-sm bg-white" />
        <ClinicSelect clinics={clinics} value={clinicFilter} onChange={setClinicFilter} allValue="all" allLabel="全医院" style={{ maxWidth: 200 }} />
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

      {/* 一括選択バー */}
      <div className="flex gap-2 items-center text-xs px-1">
        <button onClick={selectAll} className="px-2 py-0.5 border border-gray-200 rounded">全選択</button>
        <button onClick={clearSel} className="px-2 py-0.5 border border-gray-200 rounded text-gray-500">解除</button>
        <span className="text-gray-500">{selected.size}件選択中</span>
      </div>

      {/* テーブル */}
      <GroupViewTabs value={groupView} onChange={setGroupView} rows={groupRows} partyLabel="医院"
        partyActionLabel="🖨 まとめて印刷"
        onPartyAction={(_party, orderIds) => window.open(`/admin/deliveries/print?ids=${orderIds.join(",")}&merge=1`, "_blank")}
      >
      <div className="bg-white rounded overflow-auto" style={{ border: "1px solid #d0d0d0", maxHeight: "calc(100vh - 240px)" }}>
        <table className="w-full text-xs">
          <thead className="sticky top-0 bg-gray-100">
            <tr className="text-[12px] text-gray-700 font-bold border-b-2 border-gray-300">
              <th className="px-2 py-1.5 text-center w-8">
                <input type="checkbox" checked={filtered.length > 0 && selected.size === filtered.length} onChange={(e) => e.target.checked ? selectAll() : clearSel()} />
              </th>
              <th className="px-2 py-1.5 text-center w-24 whitespace-nowrap">納品日</th>
              <th className="px-2 py-1.5 text-left w-40 whitespace-nowrap">納品書No</th>
              <th className="px-2 py-1.5 text-left">医院</th>
              <th className="px-2 py-1.5 text-center w-24 whitespace-nowrap">決済</th>
              <th className="px-2 py-1.5 text-center w-16 whitespace-nowrap">商品数</th>
              <th className="px-2 py-1.5 text-right w-28 whitespace-nowrap">金額(税抜)</th>
              <th className="px-2 py-1.5 text-center w-14 whitespace-nowrap">請求</th>
              <th className="px-2 py-1.5 text-center w-14 whitespace-nowrap">操作</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr><td colSpan={9} className="px-4 py-8 text-center text-gray-400">該当納品書なし</td></tr>
            ) : filtered.map((o, i) => {
              const cl = clinicById.get(o.clinic_id)
              const its = itemsByOrder.get(o.id) || []
              return (
                <tr key={o.id} className={"border-b border-gray-100 hover:bg-blue-50/40 " + (selected.has(o.id) ? "bg-blue-100" : i % 2 === 0 ? "" : "bg-gray-50/30")}>
                  <td className="px-2 py-1.5 text-center"><input type="checkbox" checked={selected.has(o.id)} onChange={() => toggleSel(o.id)} /></td>
                  <td className="px-2 py-1.5 text-center text-[12px] text-gray-700 whitespace-nowrap">
                    {dateEdit?.id === o.id ? (
                      <span className="inline-flex items-center gap-1">
                        <input type="date" value={dateEdit.value} onChange={e => setDateEdit({ id: o.id, value: e.target.value })}
                          onKeyDown={e => { if (e.key === "Enter") saveDeliveryDate(o); if (e.key === "Escape") setDateEdit(null) }}
                          className="px-1 py-0.5 border border-gray-300 rounded text-[12px]" autoFocus />
                        <button disabled={dateSaving} onClick={() => saveDeliveryDate(o)} className="text-[11px] px-1.5 py-0.5 rounded bg-blue-600 text-white font-bold disabled:opacity-50">保存</button>
                        <button onClick={() => setDateEdit(null)} className="text-[11px] px-1.5 py-0.5 rounded border border-gray-300 text-gray-600">×</button>
                      </span>
                    ) : (
                      <button onClick={() => setDateEdit({ id: o.id, value: (o.delivered_at || o.created_at).slice(0, 10) })}
                        className="hover:bg-blue-100 rounded px-1 underline decoration-dotted underline-offset-2" title="押すと、納品日を直せます">
                        {(o.delivered_at || o.created_at).slice(0, 10)}
                      </button>
                    )}
                  </td>
                  <td className="px-2 py-1.5 font-mono text-[12px] text-gray-700 whitespace-nowrap">{o.delivery_number || o.id.slice(0, 8)}
                    {(() => {
                      const r = receipts.get(slipByOrder.get(o.id) || "")
                      if (!r) return null
                      return (
                        <>
                          {r.received_at && <span className="ml-1 text-[11px] font-bold text-emerald-700 bg-emerald-50 px-1 rounded" title={new Date(r.received_at).toLocaleString("ja-JP")}>✓受取済</span>}
                          {r.receive_issue && <button onClick={() => alert("医院からのお知らせ: " + r.receive_issue)} className="ml-1 text-[11px] font-bold text-white bg-amber-500 px-1 rounded">⚠違いあり</button>}
                        </>
                      )
                    })()}
                  </td>
                  <td className="px-2 py-1.5 whitespace-nowrap">{cl?.name || "(削除済み)"}</td>
                  <td className="px-2 py-1.5 text-center whitespace-nowrap"><PaymentBadge method={cl?.payment_method} /></td>
                  <td className="px-2 py-1.5 text-center text-gray-600 whitespace-nowrap">{its.length}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums font-bold whitespace-nowrap">{fmtYen(o.total_price || 0)}</td>
                  <td className="px-2 py-1.5 text-center whitespace-nowrap">
                    {o.invoice_id ? <span className="text-emerald-600 text-[12px]">✓</span> : <span className="text-gray-300 text-[12px]">—</span>}
                  </td>
                  <td className="px-2 py-1.5 text-center whitespace-nowrap">
                    <Link href={`/admin/deliveries/${o.id}`}><button className="text-[12px] px-2 py-0.5 border border-gray-200 rounded hover:bg-gray-50">開く</button></Link>
                    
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
