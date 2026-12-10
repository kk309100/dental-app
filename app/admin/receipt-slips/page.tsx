"use client"

// 仕入れをまとめて直す: 仕入れ登録1回分（No.）を開いて、仕入先・日付・伝票番号をまとめて直す。
// 数量・単価の修正と、丸ごとの取り消しもできる。取り消し・数量の修正は在庫にも反映し、記録を残す。
import { useEffect, useState } from "react"
import Link from "next/link"
import { supabase, fetchAll } from "@/lib/supabase"
import { logOp } from "@/lib/op-log"
import { fmtYen, parseDbDate } from "@/lib/invoice"
import SupplierSearchSelect from "../_components/SupplierSearchSelect"

type Slip = { id: string; receipt_no: number; supplier_id: string | null; invoice_number: string | null; invoice_date: string | null }
type Receipt = { id: string; supplier_invoice_id: string; product_id: string | null; quantity: number; unit_price: number | null; created_at: string; supplier_invoice_item_id: string | null }
type Supplier = { id: string; name: string; maker_name: string | null }

export default function ReceiptSlipsPage() {
  const [slips, setSlips] = useState<Slip[]>([])
  const [receipts, setReceipts] = useState<Receipt[]>([])
  const [names, setNames] = useState<Map<string, string>>(new Map())
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [loading, setLoading] = useState(true)
  const [openId, setOpenId] = useState("")
  const [head, setHead] = useState({ supplierId: "", date: "", number: "" })
  const [edit, setEdit] = useState<Map<string, { qty: string; price: string }>>(new Map())
  const [busy, setBusy] = useState(false)
  const [q, setQ] = useState("")

  async function load() {
    const rs = (await fetchAll("stock_receipts", "id,supplier_invoice_id,product_id,quantity,unit_price,created_at,supplier_invoice_item_id", (x: any) => x.not("supplier_invoice_id", "is", null).order("created_at", { ascending: false }))) as Receipt[]
    const slipIds = Array.from(new Set(rs.map(r => r.supplier_invoice_id)))
    const pids = Array.from(new Set(rs.map(r => r.product_id).filter(Boolean))) as string[]
    const heads: Slip[] = []
    for (let i = 0; i < slipIds.length; i += 100) {
      const { data } = await supabase.from("supplier_invoices").select("id,receipt_no,supplier_id,invoice_number,invoice_date").in("id", slipIds.slice(i, i + 100))
      heads.push(...((data as Slip[]) || []))
    }
    const map = new Map<string, string>()
    for (let i = 0; i < pids.length; i += 100) {
      const { data } = await supabase.from("products").select("id,name").in("id", pids.slice(i, i + 100))
      for (const p of data || []) map.set(p.id, p.name)
    }
    const { data: s } = await supabase.from("suppliers").select("id,name,maker_name").order("name").limit(50000)
    setReceipts(rs)
    setSlips(heads.sort((a, b) => b.receipt_no - a.receipt_no))
    setNames(map)
    setSuppliers((s as Supplier[]) || [])
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  const supplierName = (id: string | null) => suppliers.find(s => s.id === id)?.name || "（仕入先なし）"
  const linesOf = (id: string) => receipts.filter(r => r.supplier_invoice_id === id)
  const productName = (id: string | null) => (id && names.get(id)) || "（商品なし）"

  function open(slip: Slip) {
    if (openId === slip.id) { setOpenId(""); return }
    setOpenId(slip.id)
    setHead({ supplierId: slip.supplier_id || "", date: slip.invoice_date || "", number: slip.invoice_number || "" })
    setEdit(new Map(linesOf(slip.id).map(r => [r.id, { qty: String(r.quantity), price: r.unit_price == null ? "" : String(r.unit_price) }])))
  }

  // 在庫を delta だけ増減して、動きを記録する
  async function moveStock(productId: string, delta: number, type: string, reason: string) {
    const { data: p, error } = await supabase.from("products").select("stock").eq("id", productId).single()
    if (error || !p) throw new Error("在庫を読み取れませんでした")
    const before = Number(p.stock || 0), after = before + delta
    const { error: ue } = await supabase.from("products").update({ stock: after }).eq("id", productId)
    if (ue) throw new Error("在庫を更新できませんでした: " + ue.message)
    await supabase.from("stock_movements").insert({ product_id: productId, movement_type: type, quantity: delta, before_stock: before, after_stock: after, ref_type: "stock_receipt", reason })
  }

  // 在庫がマイナスになる商品があれば、先に確認する
  async function okToReduce(changes: { productId: string; delta: number }[]) {
    const minus: string[] = []
    for (const c of changes.filter(x => x.delta < 0)) {
      const { data } = await supabase.from("products").select("stock").eq("id", c.productId).single()
      if (Number(data?.stock || 0) + c.delta < 0) minus.push(productName(c.productId))
    }
    return minus.length === 0 || confirm(`次の商品は、在庫がマイナスになります（すでに出荷した分があるかもしれません）。続けますか？ ${minus.join("、")}`)
  }

  // 仕入先を変えたとき、間違った仕入先で覚えた「納品書の表記→商品」を、正しい仕入先へ移す
  // （前の仕入先の、ほかの仕入れにも使っている商品は、そのまま残す）
  async function moveAliases(slip: Slip, to: string) {
    const from = slip.supplier_id
    if (!from || !to || from === to) return
    for (const pid of Array.from(new Set(linesOf(slip.id).map(r => r.product_id).filter(Boolean))) as string[]) {
      const { data: other } = await supabase.from("stock_receipts").select("id").eq("supplier_id", from).eq("product_id", pid).limit(1)
      if (other && other.length > 0) continue
      const { error } = await supabase.from("supplier_product_aliases").update({ supplier_id: to }).eq("supplier_id", from).eq("product_id", pid)
      if (error) await supabase.from("supplier_product_aliases").delete().eq("supplier_id", from).eq("product_id", pid)   // 移し先に同じ表記があるときは、間違った方を消す
    }
  }

  async function save(slip: Slip) {
    if (busy) return
    const lines = linesOf(slip.id)
    const changes: { r: Receipt; qty: number; price: number | null }[] = []
    for (const r of lines) {
      const e = edit.get(r.id)
      if (!e) continue
      const qty = Number(e.qty), price = e.price === "" ? null : Number(e.price)
      if (!Number.isFinite(qty) || qty === 0 || (price !== null && !(price >= 0))) { alert("数量は0以外、単価は0以上の数字で入れてください（行をなくすときは「丸ごと取り消し」）"); return }
      if (qty !== Number(r.quantity) || price !== r.unit_price) {
        if (r.supplier_invoice_item_id) { alert("月次請求書と付け合わせ済みの行は直せません。先に付け合わせを外してください。"); return }
        changes.push({ r, qty, price })
      }
    }
    if (!confirm(`No.${slip.receipt_no} を保存しますか？`)) return
    if (!(await okToReduce(changes.filter(c => c.r.product_id).map(c => ({ productId: c.r.product_id!, delta: c.qty - Number(c.r.quantity) }))))) return
    setBusy(true)
    try {
      await moveAliases(slip, head.supplierId)
      const { error: he } = await supabase.from("supplier_invoices").update({ supplier_id: head.supplierId || null, invoice_date: head.date || slip.invoice_date, invoice_number: head.number.trim() || null }).eq("id", slip.id)
      if (he) throw new Error(he.message)
      const patch: Record<string, unknown> = { supplier_id: head.supplierId || null }
      if (head.date && head.date !== slip.invoice_date) patch.created_at = `${head.date}T12:00:00`   // 入荷日も合わせる
      const { error: pe } = await supabase.from("stock_receipts").update(patch).eq("supplier_invoice_id", slip.id)
      if (pe) throw new Error(pe.message)
      for (const c of changes) {
        const delta = c.qty - Number(c.r.quantity)
        if (delta !== 0 && c.r.product_id) await moveStock(c.r.product_id, delta, "入庫修正", `仕入れ No.${slip.receipt_no} の数量修正 ${c.r.quantity}→${c.qty}`)
        const { error } = await supabase.from("stock_receipts").update({ quantity: c.qty, unit_price: c.price }).eq("id", c.r.id)
        if (error) throw new Error(error.message)
        if (c.r.product_id && c.price && c.price > 0 && c.price !== c.r.unit_price) await supabase.from("products").update({ cost: c.price }).eq("id", c.r.product_id)
      }
      await logOp("仕入れをまとめて修正", { entity: "supplier_invoice", id: slip.id, detail: { no: slip.receipt_no, supplier_from: slip.supplier_id, supplier_to: head.supplierId, lines: changes.length } })
      setOpenId("")
      alert("保存しました")
    } catch (e) {
      alert("途中で失敗しました。内容を確認してください: " + (e as Error).message)
    } finally { await load(); setBusy(false) }
  }

  async function cancelAll(slip: Slip) {
    if (busy) return
    const lines = linesOf(slip.id)
    if (lines.some(r => r.supplier_invoice_item_id)) { alert("月次請求書と付け合わせ済みの行があります。先に付け合わせを外してください。"); return }
    if (!confirm(`No.${slip.receipt_no}（${supplierName(slip.supplier_id)}、${lines.length}品）を丸ごと取り消しますか？ この仕入れで増えた在庫を戻します。元に戻せません。`)) return
    if (!(await okToReduce(lines.filter(r => r.product_id).map(r => ({ productId: r.product_id!, delta: -Number(r.quantity) }))))) return
    setBusy(true)
    try {
      for (const r of lines) {
        // 先に記録を消してから在庫を戻す（途中で失敗しても、二重に戻らない）
        const { error } = await supabase.from("stock_receipts").delete().eq("id", r.id)
        if (error) throw new Error(error.message)
        if (r.product_id) await moveStock(r.product_id, -Number(r.quantity), "入庫取消", `仕入れ No.${slip.receipt_no} の取り消し`)
      }
      await supabase.from("supplier_invoices").delete().eq("id", slip.id)
      await logOp("仕入れを丸ごと取消", { entity: "supplier_invoice", id: slip.id, detail: { no: slip.receipt_no, lines: lines.map(r => ({ product_id: r.product_id, qty: r.quantity, price: r.unit_price })) } })
      setOpenId("")
      alert("取り消しました")
    } catch (e) {
      alert("途中で失敗しました。残りの行を確認して、もう一度お試しください: " + (e as Error).message)
    } finally { await load(); setBusy(false) }
  }

  if (loading) return <p className="text-gray-400 text-center py-12">読み込み中…</p>

  const k = q.normalize("NFKC").toLowerCase().trim()
  const shown = slips.filter(s => !k || `no.${s.receipt_no} ${supplierName(s.supplier_id)} ${s.invoice_number || ""} ${linesOf(s.id).map(r => productName(r.product_id)).join(" ")}`.normalize("NFKC").toLowerCase().includes(k))
  const input = "px-2 py-2 border border-gray-300 rounded text-base bg-white"
  return (
    <div className="max-w-3xl mx-auto space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h1 className="text-2xl font-extrabold text-gray-900">仕入れをまとめて直す</h1>
        <Link href="/admin/receivings" className="text-sm text-gray-600 underline">← 仕入履歴</Link>
      </div>
      <p className="text-sm text-gray-500">これから登録する仕入れに番号が付きます。以前の分は「仕入履歴」で1行ずつ直してください。</p>
      <input value={q} onChange={e => setQ(e.target.value)} placeholder="番号・仕入先・商品名で探す" className={input + " w-full"} />
      {shown.length === 0 && <p className="text-center py-10 text-gray-400">まだありません</p>}
      {shown.map(s => {
        const lines = linesOf(s.id)
        const total = lines.reduce((t, r) => t + Number(r.quantity) * Number(r.unit_price || 0), 0)
        return (
          <div key={s.id} className="bg-white rounded-xl border-2 border-gray-200">
            <button onClick={() => open(s)} className="w-full text-left p-4">
              <span className="text-xl font-bold">No.{s.receipt_no}　{supplierName(s.supplier_id)}</span>
              <span className="block text-sm text-gray-500">{s.invoice_date ? parseDbDate(s.invoice_date).toLocaleDateString("ja-JP") : ""}　{s.invoice_number ? `伝票 ${s.invoice_number}　` : ""}{lines.length}品　{fmtYen(total)}</span>
            </button>
            {openId === s.id && (
              <div className="border-t border-gray-200 p-4 space-y-3">
                <div>
                  <label className="block text-sm font-bold mb-1">仕入先</label>
                  <SupplierSearchSelect suppliers={suppliers} value={head.supplierId} onChange={id => setHead(h => ({ ...h, supplierId: id }))} />
                </div>
                <div className="flex gap-3 flex-wrap">
                  <label className="text-sm font-bold">入荷日<br /><input type="date" value={head.date} onChange={e => setHead(h => ({ ...h, date: e.target.value }))} className={input} /></label>
                  <label className="text-sm font-bold">伝票番号<br /><input value={head.number} onChange={e => setHead(h => ({ ...h, number: e.target.value }))} className={input} /></label>
                </div>
                {lines.map(r => (
                  <div key={r.id} className="flex items-center gap-2 flex-wrap border-t border-gray-100 pt-2">
                    <span className="flex-1 min-w-[180px] font-bold">{productName(r.product_id)}</span>
                    <label className="text-sm">数 <input type="number" value={edit.get(r.id)?.qty ?? ""} onChange={e => setEdit(m => new Map(m).set(r.id, { qty: e.target.value, price: m.get(r.id)?.price ?? "" }))} className={input + " w-20 text-right"} /></label>
                    <label className="text-sm">単価 <input type="number" value={edit.get(r.id)?.price ?? ""} onChange={e => setEdit(m => new Map(m).set(r.id, { qty: m.get(r.id)?.qty ?? "", price: e.target.value }))} className={input + " w-28 text-right"} /></label>
                  </div>
                ))}
                <div className="flex justify-between gap-2 pt-2">
                  <button onClick={() => cancelAll(s)} disabled={busy} className="px-4 py-3 rounded-lg border-2 border-red-300 text-red-600 font-bold disabled:opacity-40">丸ごと取り消し</button>
                  <button onClick={() => save(s)} disabled={busy} className="px-8 py-3 rounded-lg bg-emerald-600 text-white text-lg font-bold disabled:bg-gray-300">{busy ? "処理中…" : "保存する"}</button>
                </div>
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
