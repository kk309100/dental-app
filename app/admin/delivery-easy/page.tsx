"use client"

// かんたん納品: ① 医院を選ぶ → ② 届ける商品を確かめる → ③ 納品書を作って印刷。
// 在庫がある商品だけにチェックが付く。チェックを外した商品・足りない商品は、元の注文に残る。
import { useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { supabase, fetchAll, fetchAllData } from "@/lib/supabase"
import { withStockFlag } from "@/lib/stock-managed"
import { remainingNeed } from "@/lib/order-stock"
import { isStockOrderClinic } from "@/lib/stock-order-clinic"
import { splitOrderItems } from "@/lib/order-split"
import { shipOrders } from "@/lib/shipment"
import { bulkUpsertClinicPrices } from "@/lib/pricing"
import { fmtYen, parseDbDate } from "@/lib/invoice"
import { sortByInputOrder } from "@/lib/order-item-sort"
import { safeFrom } from "@/lib/back-to"

type Order = { id: string; clinic_id: string; status: string; created_at: string; delivery_number: string | null }
type Item = { id: string; order_id: string; product_id: string | null; product_name: string | null; quantity: number; price: number; delivered_quantity?: number | null; stock_deducted?: number | null }
type Product = { id: string; stock: number | null; stock_managed?: boolean | null }
type Clinic = { id: string; name: string; clinic_code?: string | null }

const CLOSED = ["納品済み", "納品済", "キャンセル", "取消"]

export default function EasyDeliveryPage() {
  const [orders, setOrders] = useState<Order[]>([])
  const [items, setItems] = useState<Item[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [clinics, setClinics] = useState<Clinic[]>([])
  const [loading, setLoading] = useState(true)
  const [clinicId, setClinicId] = useState("")
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ ids: string[]; clinicName: string; errors: string[] } | null>(null)

  async function load() {
    const [o, i, p, c] = await Promise.all([
      fetchAllData("orders", "id,clinic_id,status,created_at,delivery_number", (q: any) => q.order("created_at")),
      fetchAll("order_items", "id,order_id,product_id,product_name,quantity,price,delivered_quantity,stock_deducted,sort_no"),
      fetchAll("products", "id,stock,stock_managed"),
      supabase.from("clinics").select("*").limit(50000),
    ])
    const open = ((o.data as Order[]) || []).filter(x => !CLOSED.includes(x.status))
    const ids = new Set(open.map(x => x.id))
    setOrders(open)
    setItems(sortByInputOrder(((i as Item[]) || []).filter(x => ids.has(x.order_id))))
    setProducts(withStockFlag(p as any[]) as Product[])
    setClinics((c.data as Clinic[]) || [])
    setLoading(false)
  }
  useEffect(() => { load() }, [])

  // 届けられる明細。同じ商品を複数の注文が待っているときは、古い注文から順に在庫を割り当てる
  const ready = useMemo(() => {
    const stock = new Map(products.map(p => [p.id, p]))
    const used = new Map<string, number>()
    const ok = new Set<string>()
    for (const o of orders) {
      for (const it of items.filter(x => x.order_id === o.id)) {
        if (!it.product_id) continue
        const need = remainingNeed(it)
        const p = stock.get(it.product_id)
        if (need === 0 || p?.stock_managed === false) { ok.add(it.id); continue }
        const u = used.get(it.product_id) || 0
        if (u + need <= Number(p?.stock || 0)) { ok.add(it.id); used.set(it.product_id, u + need) }
      }
    }
    return ok
  }, [orders, items, products])

  const cards = useMemo(() => clinics
    .filter(c => !isStockOrderClinic(c))
    .map(c => {
      const ords = orders.filter(o => o.clinic_id === c.id)
      const ids = new Set(ords.map(o => o.id))
      const its = items.filter(i => ids.has(i.order_id))
      return { clinic: c, orders: ords, items: its, readyCount: its.filter(i => ready.has(i.id)).length }
    })
    .filter(g => g.items.length > 0)
    .sort((a, b) => Number(b.readyCount > 0) - Number(a.readyCount > 0) || a.clinic.name.localeCompare(b.clinic.name, "ja")),
    [clinics, orders, items, ready])

  // 注文の編集から戻ってきたときは、同じ医院の画面を開き直す
  const [reopened, setReopened] = useState(false)
  const [backTo, setBackTo] = useState<string | null>(null)   // 仕入れ登録などから来たときの戻り先
  useEffect(() => { setBackTo(safeFrom(new URLSearchParams(window.location.search).get("from"))) }, [])
  useEffect(() => {
    if (loading || reopened) return
    setReopened(true)
    const c = new URLSearchParams(window.location.search).get("clinic")
    if (c && cards.some(g => g.clinic.id === c)) open(c)
  }, [loading, cards, reopened])

  const current = cards.find(g => g.clinic.id === clinicId)
  const picked = current ? current.items.filter(i => checked.has(i.id)) : []
  const noPrice = picked.filter(i => !Number(i.price))

  function open(id: string) {
    const g = cards.find(x => x.clinic.id === id)
    setClinicId(id)
    setChecked(new Set((g?.items || []).filter(i => ready.has(i.id)).map(i => i.id)))
    window.scrollTo(0, 0)
  }

  async function setPrice(item: Item, price: number) {
    if (!current || !(price > 0)) return
    const { error } = await supabase.from("order_items").update({ price }).eq("id", item.id)
    if (error) { alert("金額を保存できませんでした: " + error.message); return }
    await bulkUpsertClinicPrices(current.clinic.id, [{ product_id: item.product_id, price }])
    const next = items.map(i => i.id === item.id ? { ...i, price } : i)
    setItems(next)
    const total = next.filter(i => i.order_id === item.order_id).reduce((s, i) => s + Number(i.price || 0) * Number(i.quantity || 0), 0)
    await supabase.from("orders").update({ total_price: total }).eq("id", item.order_id)
  }

  async function make() {
    if (!current || picked.length === 0 || busy) return
    if (noPrice.length > 0) { alert("金額が 0円の商品があります。黄色の欄に金額を入れてください"); return }
    if (!confirm(`${current.clinic.name}\n\n${picked.length}品の納品書を作ります。よろしいですか？`)) return
    setBusy(true)
    const targets: string[] = []
    const errors: string[] = []
    for (const o of current.orders) {
      const sel = picked.filter(i => i.order_id === o.id).map(i => i.id)
      if (sel.length === 0) continue
      const r = await splitOrderItems(o.id, sel)   // 全部選んだ注文は分けない。一部なら、選んだ分を別の注文にする
      if (r.ok && r.orderId) targets.push(r.orderId)
      else errors.push(r.error || "注文を分けられませんでした")
    }
    const s = targets.length > 0 ? await shipOrders(targets) : { shipped: [] as string[], errors: [] as string[] }
    setDone({ ids: s.shipped, clinicName: current.clinic.name, errors: [...errors, ...s.errors] })
    if (s.shipped.length > 0) {   // 納品書を作った医院を覚える（仕入れ登録の画面に戻ったとき「作成済み」と出す）
      try { const k = "denthub:deliveredClinics"; const arr: string[] = JSON.parse(sessionStorage.getItem(k) || "[]"); if (!arr.includes(current.clinic.id)) arr.push(current.clinic.id); sessionStorage.setItem(k, JSON.stringify(arr)) } catch { /* 保存できなくても、納品書は作れている */ }
    }
    setClinicId("")
    await load()
    setBusy(false)
  }

  if (loading) return <p className="text-gray-400 text-center py-12 text-lg">読み込み中…</p>

  const big = "w-full text-xl font-bold rounded-xl py-5 px-4"
  return (
    <div className="max-w-2xl mx-auto space-y-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <h1 className="text-2xl font-extrabold text-gray-900">🚚 かんたん納品</h1>
        <Link href={backTo || "/admin/shipping"} className="shrink-0 text-base font-bold px-4 py-3 rounded-xl border-2 border-gray-300 bg-white text-gray-700 hover:bg-gray-50 no-print">{backTo ? "← 仕入れ登録に戻る" : "✕ かんたん画面をやめる"}</Link>
      </div>
      <p className="text-base text-gray-600">① 医院を押す → ② 届ける商品を確かめる → ③ 納品書を印刷</p>

      {done && (
        <div className="bg-emerald-50 rounded-xl p-4 space-y-3" style={{ border: "3px solid #10b981" }}>
          {done.ids.length > 0 && (
            <>
              <p className="text-xl font-bold text-emerald-900">✅ {done.clinicName} の納品書ができました</p>
              <a href={`/admin/deliveries/print?ids=${done.ids.join(",")}&merge=1`} target="_blank" rel="noreferrer"
                className={big + " block text-center bg-emerald-600 text-white"}>🖨 納品書を印刷する</a>
            </>
          )}
          {done.errors.map((e, i) => <p key={i} className="text-base font-bold text-red-700">⚠ {e}</p>)}
          {backTo && <Link href={backTo} className={big + " block text-center bg-white border-2 border-emerald-600 text-emerald-700"}>← 仕入れ登録に戻って、次の医院へ</Link>}
          <button onClick={() => setDone(null)} className="text-base underline text-gray-600">閉じる</button>
        </div>
      )}

      {!current ? (
        <>
          {cards.length === 0 && <p className="text-center py-10 text-lg text-gray-400">届ける予定の注文はありません</p>}
          {cards.map(g => (
            <button key={g.clinic.id} onClick={() => open(g.clinic.id)} disabled={g.readyCount === 0}
              className={big + " text-left bg-white border-2 " + (g.readyCount > 0 ? "border-emerald-500 hover:bg-emerald-50" : "border-gray-200 text-gray-400")}>
              {g.clinic.name}
              <span className={"block text-base mt-1 " + (g.readyCount > 0 ? "text-emerald-700" : "text-gray-400")}>
                {g.readyCount > 0 ? `届けられる商品 ${g.readyCount}品` : "まだ届けられる商品がありません"}
                {g.items.length > g.readyCount && g.readyCount > 0 ? `（あと ${g.items.length - g.readyCount}品は入荷待ち）` : ""}
              </span>
            </button>
          ))}
        </>
      ) : (
        <>
          <button onClick={() => setClinicId("")} className="text-lg font-bold text-blue-700 underline">← 医院の一覧に戻る</button>
          <h2 className="text-2xl font-bold">{current.clinic.name}</h2>
          {current.items.map(i => {
            const can = ready.has(i.id)
            const o = current.orders.find(x => x.id === i.order_id)
            // 商品が登録されていない行（手入力）は、在庫を確かめられないので、自分でチェックしたときだけ届ける
            const selectable = can || !i.product_id
            return (
              <label key={i.id} className={"flex items-start gap-3 rounded-xl border-2 p-4 " + (checked.has(i.id) ? "border-emerald-500 bg-emerald-50" : "border-gray-200 bg-white")}>
                <input type="checkbox" disabled={!selectable} checked={checked.has(i.id)} className="mt-1 w-7 h-7 shrink-0"
                  onChange={() => setChecked(p => { const n = new Set(p); if (n.has(i.id)) n.delete(i.id); else n.add(i.id); return n })} />
                <span className="flex-1">
                  <span className={"block text-lg font-bold " + (selectable ? "text-gray-900" : "text-gray-400")}>{i.product_name}　×{i.quantity}</span>
                  <span className="block text-sm text-gray-500">
                    {o ? `${parseDbDate(o.created_at).toLocaleDateString("ja-JP")} の注文` : ""}
                    {!i.product_id ? "　※在庫を確かめられない商品です" : !can ? "　⏳ 入荷待ち" : ""}
                  </span>
                  {selectable && (
                    <span className="flex items-center flex-wrap gap-2 mt-2 text-base">
                      <span>1個</span>
                      <input key={`${i.id}-${i.price}`} type="number" inputMode="numeric" defaultValue={Number(i.price) || ""} placeholder="金額"
                        onBlur={e => { const v = Number(e.target.value); if (v !== Number(i.price)) setPrice(i, v) }}
                        className={"w-32 text-right text-lg font-bold px-3 py-2 rounded-lg border-2 " + (Number(i.price) ? "border-blue-300 bg-white" : "border-amber-400 bg-amber-50")} />
                      <span>円</span>
                      <span className="ml-auto font-bold">小計 {fmtYen(Number(i.price || 0) * Number(i.quantity || 0))}</span>
                      <Link href={`/admin/orders/${i.order_id}/edit?easy=${current.clinic.id}`} className="w-full text-sm underline text-blue-700">数量・商品を直す</Link>
                    </span>
                  )}
                </span>
              </label>
            )
          })}
          <p className="text-right text-xl font-bold">合計（税抜） {fmtYen(picked.reduce((t, i) => t + Number(i.price || 0) * Number(i.quantity || 0), 0))}</p>
          <button onClick={make} disabled={busy || picked.length === 0}
            className={big + " bg-emerald-600 text-white disabled:bg-gray-300 sticky bottom-3"}>
            {busy ? "作っています…" : `納品書を作る（${picked.length}品）`}
          </button>
        </>
      )}

      <p className="text-sm text-gray-400 pt-4">金額や数量を細かく直すときは <Link href="/admin/shipping" className="underline">くわしい出荷画面</Link> を使ってください。</p>
    </div>
  )
}
