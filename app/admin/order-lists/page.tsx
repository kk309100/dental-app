"use client"

// 固定の商品リストから注文する。リストを作って商品を登録しておき、数量を入れて注文画面へ引き継ぐ。
import { useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { supabase, fetchAll, fetchInChunks } from "@/lib/supabase"
import { applyProductSearch } from "@/lib/product-search"
import { fmtYen } from "@/lib/invoice"

type List = { id: string; name: string }
type Item = { id: string; product_id: string; sort_no: number }
type Product = { id: string; name: string; product_code: string | null; price: number | null }
type Clinic = { id: string; name: string }
const COLS = "id,name,product_code,price"

export default function OrderListsPage() {
  const router = useRouter()
  const [lists, setLists] = useState<List[]>([])
  const [listId, setListId] = useState("")
  const [items, setItems] = useState<Item[]>([])
  const [products, setProducts] = useState<Map<string, Product>>(new Map())
  const [clinics, setClinics] = useState<Clinic[]>([])
  const [clinicName, setClinicName] = useState("")
  const [qty, setQty] = useState<Record<string, number>>({})
  const [editing, setEditing] = useState(false)
  const [q, setQ] = useState("")
  const [found, setFound] = useState<Product[]>([])
  const [error, setError] = useState("")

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
    fetchAll("clinics", "id,name", (x: any) => x.order("name").order("id")).then(c => setClinics(c as Clinic[]))
  }, [])
  useEffect(() => { setQty({}); loadItems(listId) }, [listId])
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
    const name = prompt("新しいリストの名前（例：矯正セット、いつもの消耗品）")?.trim()
    if (!name) return
    const { data, error } = await supabase.from("order_lists").insert({ name }).select("id").single()
    if (error || !data) { alert("作れませんでした: " + error?.message); return }
    await loadLists(); setListId(data.id); setEditing(true)
  }
  async function renameList() {
    const name = prompt("リストの名前", lists.find(l => l.id === listId)?.name)?.trim()
    if (!name) return
    const { error } = await supabase.from("order_lists").update({ name }).eq("id", listId)
    if (error) alert("変更できませんでした: " + error.message)
    await loadLists()
  }
  async function deleteList() {
    if (!confirm(`リスト「${lists.find(l => l.id === listId)?.name}」を削除しますか？（商品や注文は消えません）`)) return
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

  const picked = items.filter(i => (qty[i.product_id] || 0) > 0)
  function toOrder() {
    const clinic = clinics.find(c => c.name === clinicName)
    if (!clinic) { alert("医院を選んでください"); return }
    if (picked.length === 0) { alert("数量を入れてください"); return }
    const param = picked.map(i => `${i.product_id}:${qty[i.product_id]}`).join(";")
    router.push(`/admin/orders/new?clinic=${clinic.id}&items=${encodeURIComponent(param)}`)
  }

  const input = "border-2 border-gray-300 rounded-lg bg-white px-3 py-3 text-lg"
  const btn = "px-4 py-3 rounded-lg border-2 font-bold"
  return (
    <div className="max-w-3xl mx-auto space-y-3 pb-28">
      <h1 className="text-2xl font-extrabold text-gray-900">商品リストから注文</h1>
      {error && <p className="text-red-600">{error}</p>}
      <div className="flex gap-2 flex-wrap">
        {lists.map(l => (
          <button key={l.id} onClick={() => { setListId(l.id); setEditing(false) }} className={btn + (l.id === listId ? " bg-blue-600 border-blue-600 text-white" : " bg-white border-gray-300 text-gray-700")}>{l.name}</button>
        ))}
        <button onClick={createList} className={btn + " bg-white border-dashed border-blue-400 text-blue-700"}>＋ 新しいリスト</button>
      </div>
      {!listId && <p className="text-gray-400 py-8 text-center">{lists.length ? "リストを選んでください" : "「＋ 新しいリスト」で作ります"}</p>}

      {listId && (
        <>
          <div className="flex gap-2 flex-wrap justify-end">
            <button onClick={() => setEditing(e => !e)} className={btn + " bg-white border-gray-300"}>{editing ? "編集を終わる" : "商品を追加・並べ替え"}</button>
            {editing && <button onClick={renameList} className={btn + " bg-white border-gray-300"}>名前を変える</button>}
            {editing && <button onClick={deleteList} className={btn + " bg-white border-red-300 text-red-600"}>リストを削除</button>}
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
            <label className="block font-bold">医院
              <input list="clinic-names" value={clinicName} onChange={e => setClinicName(e.target.value)} placeholder="医院名を入れて選ぶ" className={input + " w-full font-normal"} />
              <datalist id="clinic-names">{clinics.map(c => <option key={c.id} value={c.name} />)}</datalist>
            </label>
          )}
          <div className="bg-white border-2 border-gray-200 rounded-xl divide-y divide-gray-100">
            {items.map((it, i) => {
              const p = products.get(it.product_id)
              const n = qty[it.product_id] || 0
              const set = (v: number) => setQty(m => ({ ...m, [it.product_id]: Math.max(0, v) }))
              return (
                <div key={it.id} className={"flex items-center gap-3 p-3 flex-wrap " + (n > 0 && !editing ? "bg-blue-50" : "")}>
                  <div className="flex-1 min-w-[180px]">
                    <p className="font-bold text-lg">{p?.name || "（削除された商品）"}</p>
                    <p className="text-xs text-gray-500">{p?.product_code}　{fmtYen(p?.price || 0)}</p>
                  </div>
                  {editing ? (
                    <div className="flex gap-1">
                      <button onClick={() => move(i, -1)} className="w-11 h-11 border-2 border-gray-300 rounded-lg">↑</button>
                      <button onClick={() => move(i, 1)} className="w-11 h-11 border-2 border-gray-300 rounded-lg">↓</button>
                      <button onClick={() => removeItem(it.id)} className="px-3 h-11 border-2 border-red-300 text-red-600 rounded-lg font-bold">外す</button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1">
                      <button onClick={() => set(n - 1)} className="w-12 h-12 text-2xl border-2 border-gray-300 rounded-lg">−</button>
                      <input type="number" min={0} value={n || ""} onChange={e => set(Number(e.target.value))} placeholder="0" className="w-20 h-12 text-center text-xl font-bold border-2 border-gray-300 rounded-lg" />
                      <button onClick={() => set(n + 1)} className="w-12 h-12 text-2xl border-2 border-gray-300 rounded-lg">＋</button>
                    </div>
                  )}
                </div>
              )
            })}
            {items.length === 0 && <p className="text-center text-gray-400 py-6">商品がまだありません。「商品を追加・並べ替え」から入れてください</p>}
          </div>
          {!editing && items.length > 0 && (
            <button onClick={toOrder} disabled={picked.length === 0} className="w-full py-5 rounded-xl bg-emerald-600 text-white text-xl font-bold disabled:bg-gray-300">
              {picked.length}品を注文画面へ
            </button>
          )}
        </>
      )}
    </div>
  )
}
