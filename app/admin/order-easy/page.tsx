"use client"

// かんたん注文: ① 医院を選ぶ → ② 商品と数を入れる → ③ 注文を確定する。
// 確定すると受注処理まで行う（準備中）: 在庫がある商品は在庫から取り置き、足りない分は発注プールへ入れる。
import { useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { supabase } from "@/lib/supabase"
import { applyProductSearch } from "@/lib/product-search"
import { defaultSellPrice, bulkUpsertClinicPrices } from "@/lib/pricing"
import { poolFromOrders, forceAddOrderItemToPool } from "@/lib/po-pool"
import { reserveOrderStock } from "@/lib/order-stock"
import { fmtYen } from "@/lib/invoice"

type Clinic = { id: string; name: string; price_mode?: string | null; price_rate?: number | null }
type Product = { id: string; name: string; manufacturer: string | null; price: number | null; cost: number | null; stock: number | null; stock_managed?: boolean | null }
type Line = { product: Product; qty: number; price: number; force?: boolean }   // force: 在庫があっても発注する

const kata = (s: string) => String(s || "").normalize("NFKC").toLowerCase().replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60)).replace(/\s+/g, "")

export default function EasyOrderPage() {
  const [clinics, setClinics] = useState<Clinic[]>([])
  const [clinicQ, setClinicQ] = useState("")
  const [clinic, setClinic] = useState<Clinic | null>(null)
  const [remembered, setRemembered] = useState<Map<string, number>>(new Map())
  const [q, setQ] = useState("")
  const [found, setFound] = useState<Product[]>([])
  const [searching, setSearching] = useState(false)
  const [lines, setLines] = useState<Line[]>([])
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ number: string; clinic: string; notes: string[] } | null>(null)
  const seq = useRef(0)

  useEffect(() => {
    supabase.from("clinics").select("*").order("name").limit(50000).then(r => setClinics((r.data as Clinic[]) || []))
  }, [])

  useEffect(() => {
    const n = ++seq.current
    if (!q.trim()) { setFound([]); setSearching(false); return }
    setSearching(true)
    const t = setTimeout(async () => {
      const { data } = await applyProductSearch(supabase.from("products").select("id,name,manufacturer,price,cost,stock,stock_managed"), q).order("name").limit(30)
      if (n !== seq.current) return
      setFound((data as Product[]) || [])
      setSearching(false)
    }, 200)
    return () => clearTimeout(t)
  }, [q])

  const clinicList = useMemo(() => {
    const k = kata(clinicQ)
    return clinics.filter(c => !k || kata(c.name).includes(k)).slice(0, 30)
  }, [clinics, clinicQ])

  async function chooseClinic(c: Clinic) {
    setClinic(c)
    setDone(null)
    const { data } = await supabase.from("clinic_prices").select("product_id,unit_price").eq("clinic_id", c.id).limit(10000)
    setRemembered(new Map((data || []).map((x: { product_id: string; unit_price: number }) => [x.product_id, Number(x.unit_price)])))
    window.scrollTo(0, 0)
  }

  function add(p: Product) {
    setLines(ls => ls.some(l => l.product.id === p.id)
      ? ls.map(l => l.product.id === p.id ? { ...l, qty: l.qty + 1 } : l)
      : [...ls, { product: p, qty: 1, price: defaultSellPrice(clinic, p, remembered.get(p.id)) }])
    setQ("")
  }
  const change = (id: string, patch: Partial<Line>) => setLines(ls => ls.map(l => l.product.id === id ? { ...l, ...patch } : l))

  const total = lines.reduce((s, l) => s + l.price * l.qty, 0)
  const noPrice = lines.some(l => !(l.price > 0))

  async function confirmOrder() {
    if (!clinic || lines.length === 0 || busy) return
    if (lines.some(l => !(l.qty > 0))) { alert("数が 0 の商品があります"); return }
    const warn = noPrice ? "※金額が 0円の商品があります（納品書を作る前に、金額を入れてください）" : ""
    if (!confirm(`${warn ? warn + " / " : ""}${clinic.name}\n\n${lines.length}品、合計（税抜） ${fmtYen(total)}\nこの内容で注文を確定します。よろしいですか？`)) return
    setBusy(true)
    const now = new Date()
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString()
    const { data: todays } = await supabase.from("orders").select("id").gte("created_at", start)
    const number = `DN-${ymd}-${String((todays?.length || 0) + 1).padStart(4, "0")}-${Math.floor(Math.random() * 900) + 100}`

    const head: Record<string, unknown> = { clinic_id: clinic.id, status: "準備中", total_price: total, delivery_number: number, source: "admin" }
    const rep = localStorage.getItem("denthub:sales_rep")
    if (rep) head.sales_rep = rep
    const { data: order, error } = await supabase.from("orders").insert([head]).select("id").single()
    if (error || !order) { alert("注文を保存できませんでした: " + (error?.message || "")); setBusy(false); return }
    const { data: saved, error: ie } = await supabase.from("order_items").insert(lines.map((l, i) => ({ order_id: order.id, product_id: l.product.id, product_name: l.product.name, quantity: l.qty, price: l.price, sort_no: i + 1 }))).select("id,product_id")
    if (ie) {
      await supabase.from("orders").delete().eq("id", order.id)   // 明細が保存できなかったので、注文も残さない
      alert("商品を保存できませんでした: " + ie.message); setBusy(false); return
    }

    // ここからは注文が保存できたあとの処理。失敗しても注文は残る
    const notes: string[] = []
    try {
      await bulkUpsertClinicPrices(clinic.id, lines.map(l => ({ product_id: l.product.id, price: l.price })))
      // 「在庫があっても発注する」商品は、注文の数をそのまま発注プールへ（在庫からは引かない）
      const forcedIds: string[] = []
      let forced = 0
      for (const l of lines.filter(x => x.force)) {
        const it = (saved || []).find(x => x.product_id === l.product.id)
        if (!it) continue
        forcedIds.push(it.id)
        const f = await forceAddOrderItemToPool(it.id, undefined, l.qty)
        if (f.ok) forced++
        else notes.push(`⚠ ${l.product.name} を発注プールに入れられませんでした: ${f.error}`)
      }
      const r = await poolFromOrders([order.id])   // 足りない分を発注プールへ（上で入れた行は、二重に入らない）
      const s = await reserveOrderStock(order.id, "かんたん注文（在庫を確保）", forcedIds)   // 足りる商品は在庫から取り置く
      const added = forced + r.pos.reduce((t, p) => t + p.added_items, 0)
      if (s.reserved > 0) notes.push(`在庫から用意する商品：${s.reserved}品`)
      if (added > 0) notes.push(`発注が必要な商品：${added}品（発注プールに入れました）`)
      if (r.skippedNoSupplier > 0) notes.push(`⚠ 仕入先が決まっていない商品が ${r.skippedNoSupplier}品あります。発注プールで仕入先を選んでください`)
      for (const e of [...r.errors, ...s.errors]) notes.push("⚠ " + e)
    } catch (e) {
      notes.push("⚠ 注文は保存できましたが、在庫の取り置き・発注の準備ができませんでした。注文管理で確認してください：" + (e as Error).message)
    }
    setDone({ number, clinic: clinic.name, notes })
    setClinic(null); setClinicQ(""); setLines([]); setQ("")
    setBusy(false)
    window.scrollTo(0, 0)
  }

  const big = "w-full text-xl font-bold rounded-xl py-5 px-4"
  const field = "w-full text-xl px-4 py-4 rounded-xl border-2 border-gray-300 bg-white"
  return (
    <div className="max-w-2xl mx-auto space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h1 className="text-2xl font-extrabold text-gray-900">📝 かんたん注文</h1>
        <Link href="/admin/orders/new" className="shrink-0 text-base font-bold px-4 py-3 rounded-xl border-2 border-gray-300 bg-white text-gray-700 hover:bg-gray-50">✕ かんたん画面をやめる</Link>
      </div>
      <p className="text-base text-gray-600">① 医院を選ぶ → ② 商品と数を入れる → ③ 注文を確定</p>

      {done && (
        <div className="bg-emerald-50 rounded-xl p-4 space-y-2" style={{ border: "3px solid #10b981" }}>
          <p className="text-xl font-bold text-emerald-900">✅ {done.clinic} の注文を受け付けました</p>
          <p className="text-base">注文番号：{done.number}</p>
          {done.notes.map((n, i) => <p key={i} className="text-base">{n}</p>)}
          <Link href="/admin/delivery-easy" className={big + " block text-center bg-emerald-600 text-white"}>🚚 納品書を作る</Link>
        </div>
      )}

      {!clinic ? (
        <>
          <h2 className="text-xl font-bold">① 医院を選ぶ</h2>
          <input value={clinicQ} onChange={e => setClinicQ(e.target.value)} placeholder="医院の名前を入れる" className={field} />
          {clinicList.map(c => (
            <button key={c.id} onClick={() => chooseClinic(c)} className={big + " text-left bg-white border-2 border-blue-400 hover:bg-blue-50"}>{c.name}</button>
          ))}
        </>
      ) : (
        <>
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-2xl font-bold">{clinic.name}</h2>
            <button onClick={() => { if (lines.length === 0 || confirm("入れた商品を消して、医院を選び直します。よろしいですか？")) { setClinic(null); setLines([]); setQ("") } }} className="text-base font-bold text-blue-700 underline shrink-0">医院を変える</button>
          </div>

          <h3 className="text-xl font-bold">② 商品を探して、押す</h3>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="商品の名前を入れる" className={field} />
          {q.trim() && (
            <div className="space-y-2">
              {searching && <p className="text-gray-400">探しています…</p>}
              {!searching && found.length === 0 && <p className="text-lg text-gray-500">見つかりません。短い言葉で入れてみてください</p>}
              {found.map(p => (
                <button key={p.id} onClick={() => add(p)} className="w-full text-left rounded-xl border-2 border-gray-200 bg-white p-4 hover:bg-blue-50">
                  <span className="block text-lg font-bold">{p.name}</span>
                  <span className="block text-sm text-gray-500">{p.manufacturer || ""}　{p.stock_managed === false ? "" : `在庫 ${Number(p.stock || 0)}`}　{fmtYen(defaultSellPrice(clinic, p, remembered.get(p.id)))}</span>
                </button>
              ))}
              {found.length === 30 && <p className="text-gray-500">ほかにもあります。言葉を足すと絞れます</p>}
            </div>
          )}

          {lines.map(l => (
            <div key={l.product.id} className="rounded-xl border-2 border-emerald-500 bg-emerald-50 p-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <span className="text-lg font-bold">{l.product.name}</span>
                <button onClick={() => setLines(ls => ls.filter(x => x.product.id !== l.product.id))} className="shrink-0 text-base font-bold text-red-600 underline">消す</button>
              </div>
              <div className="flex items-center gap-3 justify-end">
                <span className="text-base">数</span>
                <button onClick={() => change(l.product.id, { qty: Math.max(1, l.qty - 1) })} className="w-14 h-14 text-3xl font-bold rounded-lg border-2 border-gray-300 bg-white">−</button>
                <input type="number" inputMode="numeric" value={l.qty || ""} onChange={e => change(l.product.id, { qty: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} className="w-20 h-14 text-center text-2xl font-bold rounded-lg border-2 border-gray-300 bg-white" />
                <button onClick={() => change(l.product.id, { qty: l.qty + 1 })} className="w-14 h-14 text-3xl font-bold rounded-lg border-2 border-gray-300 bg-white">＋</button>
              </div>
              <div className="flex items-center gap-2 justify-end flex-wrap">
                <span className="text-base">1個</span>
                <input type="number" inputMode="numeric" value={l.price || ""} onChange={e => change(l.product.id, { price: Math.max(0, Number(e.target.value) || 0) })} placeholder="金額"
                  className={"w-32 text-right text-xl font-bold px-3 py-2 rounded-lg border-2 " + (l.price > 0 ? "border-blue-300 bg-white" : "border-amber-400 bg-amber-50")} />
                <span className="text-base">円</span>
                <span className="text-lg font-bold ml-3">小計 {fmtYen(l.price * l.qty)}</span>
              </div>
              <button onClick={() => change(l.product.id, { force: !l.force })}
                className={"w-full text-lg font-bold rounded-lg border-2 py-3 " + (l.force ? "border-orange-500 bg-orange-500 text-white" : "border-orange-300 bg-white text-orange-700")}>
                {l.force ? `✓ 発注します（${l.qty}個）　押すと取り消し` : "在庫があっても発注する"}
              </button>
            </div>
          ))}

          {lines.length > 0 && <p className="text-right text-2xl font-bold">合計（税抜） {fmtYen(total)}</p>}
          <button onClick={confirmOrder} disabled={busy || lines.length === 0} className={big + " bg-emerald-600 text-white disabled:bg-gray-300 sticky bottom-3"}>
            {busy ? "保存しています…" : `③ 注文を確定する（${lines.length}品）`}
          </button>
        </>
      )}
    </div>
  )
}
