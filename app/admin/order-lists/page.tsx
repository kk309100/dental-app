"use client"

// テンプレート注文。紙の注文書のような一覧に数量を入れて、この画面でそのまま注文を作る。
// テンプレートは order_lists / order_list_items に保存する。
import { useEffect, useState } from "react"
import { supabase, fetchAll, fetchInChunks } from "@/lib/supabase"
import { applyProductSearch } from "@/lib/product-search"
import { romajiAlt } from "@/lib/romaji"
import { fmtYen } from "@/lib/invoice"
import { bulkUpsertClinicPrices, defaultSellPrice, type ClinicPrice, type ClinicPriceRule } from "@/lib/pricing"
import { poolFromOrders } from "@/lib/po-pool"

type List = { id: string; name: string }
type Item = { id: string; product_id: string; sort_no: number }
type Product = { id: string; name: string; product_code: string | null; price: number | null; cost: number | null }
type Clinic = ClinicPriceRule & { id: string; name: string; corporate_name?: string | null; clinic_code?: string | null }
const COLS = "id,name,product_code,price,cost"

function nfkc(s: string) { return String(s || "").normalize("NFKC").toLowerCase() }
function kata(s: string) { return s.replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60)) }
function searchKey(s: string) { return kata(nfkc(s)) }

export default function OrderListsPage() {
  const [lists, setLists] = useState<List[]>([])
  const [listId, setListId] = useState("")
  const [items, setItems] = useState<Item[]>([])
  const [products, setProducts] = useState<Map<string, Product>>(new Map())
  const [clinics, setClinics] = useState<Clinic[]>([])
  const [clinicId, setClinicId] = useState("")
  const [clinicQuery, setClinicQuery] = useState("")
  const [clinicOpen, setClinicOpen] = useState(false)
  const [qty, setQty] = useState<Record<string, number>>({})
  const [editing, setEditing] = useState(false)
  const [q, setQ] = useState("")
  const [found, setFound] = useState<Product[]>([])
  const [error, setError] = useState("")
  const [remembered, setRemembered] = useState<Map<string, number>>(new Map())  // その医院に前回売った価格
  const [prices, setPrices] = useState<Record<string, number>>({})              // この画面で直した単価
  const [poolNow, setPoolNow] = useState(false)
  const [saving, setSaving] = useState(false)
  const clinic = clinics.find(c => c.id === clinicId)
  const k = searchKey(clinicQuery)
  const k2 = romajiAlt(clinicQuery) ? searchKey(romajiAlt(clinicQuery)!) : ""   // ローマ字入力でもカタカナ名を探せるように
  const filteredClinics = clinics.filter(c => {
    if (!k) return true
    const t = searchKey(`${c.name} ${c.corporate_name || ""} ${c.clinic_code || ""}`)
    return t.includes(k) || (!!k2 && t.includes(k2))
  }).slice(0, 50)
  const pickClinic = (c: Clinic) => { setClinicId(c.id); setClinicQuery(""); setClinicOpen(false) }

  async function loadLists() {
    const { data, error } = await supabase.from("order_lists").select("id,name").order("name")
    if (error) setError("商品リストを読み込めませんでした: " + error.message)
    setLists((data as List[]) || [])
  }
  async function loadItems(id: string) {
    if (!id) { setItems([]); return }
    const rows = (await fetchAll("order_list_items", "id,product_id,sort_no", (x: any) => x.eq("list_id", id).order("sort_no").order("id"))) as Item[]
    const ps = rows.length ? (await fetchInChunks("products", COLS, "id", rows.map(r => r.product_id))).data as Product[] : []
    setProducts(new Map(ps.map(p => [p.id, p])))
    setItems(rows)
  }
  useEffect(() => {
    loadLists()
    fetchAll("clinics", "*", (x: any) => x.order("name").order("id")).then(c => setClinics(c as Clinic[]))
  }, [])
  useEffect(() => { setQty({}); setPrices({}); loadItems(listId) }, [listId])
  useEffect(() => {
    setRemembered(new Map()); setPrices({})
    if (!clinic?.id) return
    let stop = false
    fetchAll("clinic_prices", "product_id,unit_price", (x: any) => x.eq("clinic_id", clinic.id).order("product_id")).then(rows => {
      if (!stop) setRemembered(new Map((rows as ClinicPrice[]).map(r => [r.product_id, Number(r.unit_price)])))
    })
    return () => { stop = true }
  }, [clinic?.id])
  useEffect(() => {
    if (!q.trim()) { setFound([]); return }
    let stop = false
    const t = setTimeout(async () => {
      const { data } = await applyProductSearch(supabase.from("products").select(COLS), q).order("name").limit(30)
      if (!stop) setFound((data as Product[]) || [])
    }, 250)
    return () => { stop = true; clearTimeout(t) }
  }, [q])

  async function createList() {
    const name = prompt("新しいテンプレートの名前（例：矯正セット、いつもの消耗品）")?.trim()
    if (!name) return
    const { data, error } = await supabase.from("order_lists").insert({ name }).select("id").single()
    if (error || !data) { alert("作れませんでした: " + error?.message); return }
    await loadLists(); setListId(data.id); setEditing(true)
  }
  async function renameList() {
    const name = prompt("テンプレートの名前", lists.find(l => l.id === listId)?.name)?.trim()
    if (!name) return
    const { error } = await supabase.from("order_lists").update({ name }).eq("id", listId)
    if (error) alert("変更できませんでした: " + error.message)
    await loadLists()
  }
  async function deleteList() {
    if (!confirm(`テンプレート「${lists.find(l => l.id === listId)?.name}」を削除しますか？（商品や注文は消えません）`)) return
    const { error } = await supabase.from("order_lists").delete().eq("id", listId)
    if (error) { alert("削除できませんでした: " + error.message); return }
    setListId(""); setEditing(false); await loadLists()
  }
  async function addProduct(p: Product) {
    if (items.some(i => i.product_id === p.id)) { alert("もう入っています"); return }
    const { error } = await supabase.from("order_list_items").insert({ list_id: listId, product_id: p.id, sort_no: Math.max(0, ...items.map(i => i.sort_no)) + 1 })
    if (error) { alert("追加できませんでした: " + error.message); return }
    setQ(""); setFound([]); await loadItems(listId)
  }
  async function removeItem(id: string) {
    const { error } = await supabase.from("order_list_items").delete().eq("id", id)
    if (error) { alert("外せませんでした: " + error.message); return }
    await loadItems(listId)
  }
  async function move(i: number, dir: -1 | 1) {
    const next = [...items], j = i + dir
    if (j < 0 || j >= next.length) return
    ;[next[i], next[j]] = [next[j], next[i]]
    setItems(next.map((r, n) => ({ ...r, sort_no: n + 1 })))
    for (let n = 0; n < next.length; n++) {
      if (next[n].sort_no !== n + 1) await supabase.from("order_list_items").update({ sort_no: n + 1 }).eq("id", next[n].id)
    }
  }

  const priceOf = (id: string) => {
    const p = products.get(id)
    return prices[id] ?? (p ? defaultSellPrice(clinic, p, remembered.get(id)) : 0)
  }
  const picked = items.filter(i => (qty[i.product_id] || 0) > 0 && products.has(i.product_id))
  const total = picked.reduce((s, i) => s + priceOf(i.product_id) * qty[i.product_id], 0)

  async function createOrder() {
    if (!clinic) { alert("医院を選んでください"); return }
    if (picked.length === 0) { alert("数量を入れてください"); return }
    if (!confirm(`${clinic.name} の注文を作ります（${picked.length}品、合計 ${fmtYen(total)}）。よろしいですか？`)) return
    setSaving(true)
    try {
      const now = new Date()
      const pad = (n: number) => String(n).padStart(2, "0")
      const day = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString()
      const { count } = await supabase.from("orders").select("id", { count: "exact", head: true }).gte("created_at", start)
      const deliveryNumber = `DN-${day}-${String((count || 0) + 1).padStart(4, "0")}-${Math.floor(Math.random() * 900) + 100}`
      const { data: order, error: oe } = await supabase.from("orders").insert({
        clinic_id: clinic.id, status: "注文受付", total_price: total,
        delivery_number: deliveryNumber, source: "admin",
        note: `テンプレート「${lists.find(l => l.id === listId)?.name}」から作成`,
      }).select().single()
      if (oe || !order) throw new Error(oe?.message || "注文作成失敗")
      const lines = picked.map((i, n) => ({
        order_id: order.id, product_id: i.product_id, product_name: products.get(i.product_id)!.name,
        quantity: qty[i.product_id], price: priceOf(i.product_id), sort_no: n + 1,
      }))
      const { error: ie } = await supabase.from("order_items").insert(lines)
      if (ie) {
        await supabase.from("orders").delete().eq("id", order.id)   // 中身のない注文を残さない
        throw new Error(ie.message)
      }
      await bulkUpsertClinicPrices(clinic.id, lines.map(l => ({ product_id: l.product_id, price: l.price })))
      // 在庫が足りない分を発注プールへ（失敗しても注文は作成済み）
      let msg = ""
      if (poolNow) {
        try {
          await supabase.from("orders").update({ status: "準備中" }).eq("id", order.id)
          const r = await poolFromOrders([order.id])
          const added = r.pos.reduce((t, p) => t + p.added_items, 0)
          msg = added > 0 ? `\n発注プールに ${added}品 入れました。` : "\n発注プールに入れた商品はありません。"
          if (r.skippedNoSupplier > 0) msg += `\n⚠ 仕入先が決まらない ${r.skippedNoSupplier}品は、注文一覧の「プール」から仕入先を選んでください`
          if (r.errors.length) msg += "\n⚠ " + r.errors.join(" / ")
        } catch (e) {
          msg = "\n⚠ 発注プールへの追加に失敗しました（注文は作成済みです）: " + (e as Error).message
        }
      }
      alert(`✅ 注文を作成しました（${deliveryNumber}）${msg}`)
      setQty({}); setPrices({}); setClinicId("")
    } catch (e) {
      alert("エラー: " + (e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const input = "border-2 border-gray-300 rounded-lg bg-white px-3 py-3 text-lg"
  const btn = "px-4 py-3 rounded-lg border-2 font-bold"
  return (
    <div className="max-w-3xl mx-auto space-y-3 pb-28">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h1 className="text-2xl font-extrabold text-gray-900">テンプレート注文</h1>
        <button onClick={createList} className={btn + " bg-white border-dashed border-blue-400 text-blue-700"}>＋ 新しいテンプレート</button>
      </div>
      {error && <p className="text-red-600">{error}</p>}
      <label className="block font-bold">テンプレート
        <select value={listId} onChange={e => { setListId(e.target.value); setEditing(false) }} className={input + " w-full font-normal"}>
          <option value="">選んでください</option>
          {lists.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      </label>
      {!listId && <p className="text-gray-400 py-8 text-center">{lists.length ? "テンプレートを選んでください" : "「＋ 新しいテンプレート」で作ります"}</p>}

      {listId && (
        <>
          <div className="flex gap-2 flex-wrap justify-end">
            <button onClick={() => setEditing(e => !e)} className={btn + " bg-white border-gray-300"}>{editing ? "編集を終わる" : "商品を追加・並べ替え"}</button>
            {editing && <button onClick={renameList} className={btn + " bg-white border-gray-300"}>名前を変える</button>}
            {editing && <button onClick={deleteList} className={btn + " bg-white border-red-300 text-red-600"}>テンプレートを削除</button>}
          </div>
          {editing && (
            <div>
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="追加する商品を検索（商品名・コード）" className={input + " w-full"} />
              {found.length > 0 && (
                <div className="border border-gray-200 rounded-lg bg-white mt-1 max-h-72 overflow-auto">
                  {found.map(p => (
                    <button key={p.id} onClick={() => addProduct(p)} className="block w-full text-left px-3 py-2 border-b border-gray-100 hover:bg-blue-50">
                      <span className="font-bold">{p.name}</span><span className="block text-xs text-gray-500">{p.product_code}　{fmtYen(p.price || 0)}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {!editing && (
            <div className="relative">
              <label className="block font-bold" htmlFor="clinic-search">医院</label>
              <input id="clinic-search" lang="ja" autoComplete="off"
                value={clinicOpen ? clinicQuery : (clinic?.name || "")}
                onChange={e => { setClinicQuery(e.target.value); setClinicOpen(true) }}
                onFocus={() => { setClinicQuery(""); setClinicOpen(true) }}
                onBlur={() => setTimeout(() => setClinicOpen(false), 150)}
                onKeyDown={e => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && filteredClinics[0]) { e.preventDefault(); pickClinic(filteredClinics[0]); e.currentTarget.blur() }
                }}
                placeholder="🔍 医院名・医院コードで検索" className={input + " w-full"} />
              {clinicOpen && (
                <div className="absolute z-20 left-0 right-0 mt-1 max-h-80 overflow-auto bg-white border-2 border-gray-300 rounded-lg shadow-lg">
                  {filteredClinics.length === 0 ? <p className="px-3 py-3 text-gray-400">該当する医院なし</p> : filteredClinics.map(c => (
                    <button key={c.id} type="button" onMouseDown={e => { e.preventDefault(); pickClinic(c); (document.activeElement as HTMLElement | null)?.blur() }}
                      className={"block w-full text-left px-3 py-3 border-b border-gray-100 hover:bg-blue-50 " + (c.id === clinicId ? "bg-blue-50" : "")}>
                      <span className="font-bold">{c.name}</span>{c.clinic_code && <span className="text-gray-400 text-sm ml-2">#{c.clinic_code}</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {items.length === 0 ? (
            <p className="text-center text-gray-400 py-6">商品がまだありません。「商品を追加・並べ替え」から入れてください</p>
          ) : (
            <table className="w-full bg-white border-2 border-gray-400 border-collapse">
              <thead className="bg-gray-100 text-sm">
                <tr>
                  <th className="border border-gray-300 p-2 text-left">商品名</th>
                  {!editing && <th className="border border-gray-300 p-2 w-28">単価</th>}
                  {!editing && <th className="border border-gray-300 p-2 w-20">数量</th>}
                  {!editing && <th className="border border-gray-300 p-2 w-28 hidden sm:table-cell">金額</th>}
                  {editing && <th className="border border-gray-300 p-2 w-48">並べ替え</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((it, i) => {
                  const p = products.get(it.product_id)
                  const n = qty[it.product_id] || 0
                  return (
                    <tr key={it.id} className={n > 0 && !editing ? "bg-blue-50" : ""}>
                      <td className="border border-gray-300 px-2 py-1">
                        <p className="font-bold">{p?.name || "（削除された商品）"}</p>
                        <p className="text-xs text-gray-500">{p?.product_code}</p>
                      </td>
                      {!editing && (
                        <td className="border border-gray-300 p-1">
                          <input type="number" min={0} value={p ? priceOf(it.product_id) : ""} onChange={e => setPrices(m => ({ ...m, [it.product_id]: Math.max(0, Number(e.target.value)) }))} className="w-full h-10 text-right px-1 border border-gray-200 rounded" />
                        </td>
                      )}
                      {!editing && (
                        <td className="border border-gray-300 p-1">
                          <input type="number" min={0} inputMode="numeric" disabled={!p} value={n || ""} onChange={e => setQty(m => ({ ...m, [it.product_id]: Math.max(0, Math.floor(Number(e.target.value))) }))}
                            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); (document.querySelector(`[data-qty="${i + 1}"]`) as HTMLInputElement | null)?.focus() } }}
                            data-qty={i} className="w-full h-12 text-center text-xl font-bold border-2 border-gray-400 rounded" />
                        </td>
                      )}
                      {!editing && <td className="border border-gray-300 px-2 text-right tabular-nums hidden sm:table-cell">{n > 0 ? fmtYen(priceOf(it.product_id) * n) : ""}</td>}
                      {editing && (
                        <td className="border border-gray-300 p-1">
                          <div className="flex gap-1 justify-center">
                            <button onClick={() => move(i, -1)} className="w-11 h-11 border-2 border-gray-300 rounded-lg">↑</button>
                            <button onClick={() => move(i, 1)} className="w-11 h-11 border-2 border-gray-300 rounded-lg">↓</button>
                            <button onClick={() => removeItem(it.id)} className="px-3 h-11 border-2 border-red-300 text-red-600 rounded-lg font-bold">外す</button>
                          </div>
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
          {!editing && items.length > 0 && (
            <div className="space-y-2">
              <p className="text-right text-xl font-bold">合計 {fmtYen(total)}</p>
              <label className="flex items-center justify-end gap-2">
                <input type="checkbox" checked={poolNow} onChange={e => setPoolNow(e.target.checked)} />
                不足分を発注プールへ入れる
              </label>
              <button onClick={createOrder} disabled={saving || picked.length === 0 || !clinic} className="w-full py-5 rounded-xl bg-emerald-600 text-white text-xl font-bold disabled:bg-gray-300">
                {saving ? "作成中…" : !clinic ? "医院を選んでください" : `${picked.length}品を注文する`}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
