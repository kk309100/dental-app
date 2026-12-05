"use client"

// 医院ごとの販売価格の記憶（clinic_prices）を、CSV で書き出す／取り込む。
// ・書き出し: 今つながっているデータベースの、医院×商品の価格を、CSV にする（何も書き換えない）
// ・取り込み: CSV の内容を、今つながっているデータベースへ入れる。入れる前に、件数を見せて、確認する
//   - 医院・商品が、このデータベースにないものは、入れない
//   - すでに同じ組み合わせがあるものは、そのまま残す（「違う価格は上書き」を選んだときだけ、CSV の価格にする）
//   - 取り込みの直前に、いまの価格の記憶を、バックアップとして、自動でダウンロードする
import { useState } from "react"
import { supabase, fetchAll } from "@/lib/supabase"
import { toCSV, downloadCSV, parseCSV } from "@/lib/csv"
import { logOp } from "@/lib/op-log"

type Price = { id?: string; clinic_id: string; product_id: string; unit_price: number; note: string | null; last_sold_at: string | null; updated_at: string | null }
type Plan = { add: Price[]; same: number; diff: { row: Price; current: number }[]; noClinic: number; noProduct: number; bad: number; total: number }

const stamp = () => new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "")

export default function PriceMigratePage() {
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState("")
  const [plan, setPlan] = useState<Plan | null>(null)
  const [overwrite, setOverwrite] = useState(false)
  const [fileName, setFileName] = useState("")

  async function exportAll(): Promise<number> {
    const [prices, clinics, products] = await Promise.all([
      fetchAll("clinic_prices", "id,clinic_id,product_id,unit_price,note,last_sold_at,updated_at", (q: any) => q.order("id")),
      fetchAll("clinics", "id,name", (q: any) => q.order("id")),
      fetchAll("products", "id,name", (q: any) => q.order("id")),
    ])
    const cn = new Map((clinics as any[]).map(c => [c.id, c.name]))
    const pn = new Map((products as any[]).map(p => [p.id, p.name]))
    const rows = (prices as any[]).map(p => ({
      clinic_id: p.clinic_id, product_id: p.product_id, unit_price: p.unit_price, last_sold_at: p.last_sold_at, updated_at: p.updated_at, note: p.note,
      医院名: cn.get(p.clinic_id) || "", 商品名: pn.get(p.product_id) || "",
    }))
    if (rows.length === 0) return 0
    downloadCSV(`clinic_prices_${stamp()}.csv`, toCSV(rows, ["clinic_id", "product_id", "unit_price", "last_sold_at", "updated_at", "note", "医院名", "商品名"]))
    return rows.length
  }

  async function doExport() {
    setBusy(true); setMsg("")
    try {
      const n = await exportAll()
      setMsg(n > 0 ? `✅ ${n}件を、CSV に書き出しました（ダウンロードのフォルダに入っています）` : "書き出す価格の記憶が、ありませんでした")
    } catch (e) { setMsg("❌ 書き出しに失敗しました: " + (e as Error).message) }
    setBusy(false)
  }

  async function onFile(f: File | null) {
    setPlan(null); setMsg("")
    if (!f) return
    setFileName(f.name); setBusy(true)
    try {
      const rows = parseCSV(await f.text())
      const [cur, clinics, products] = await Promise.all([
        fetchAll("clinic_prices", "clinic_id,product_id,unit_price", (q: any) => q.order("id")),
        fetchAll("clinics", "id", (q: any) => q.order("id")),
        fetchAll("products", "id", (q: any) => q.order("id")),
      ])
      const clinicSet = new Set((clinics as any[]).map(c => c.id))
      const productSet = new Set((products as any[]).map(p => p.id))
      const curMap = new Map((cur as any[]).map(c => [c.clinic_id + "|" + c.product_id, Number(c.unit_price)]))
      const seen = new Set<string>()
      const p: Plan = { add: [], same: 0, diff: [], noClinic: 0, noProduct: 0, bad: 0, total: rows.length }
      for (const r of rows) {
        const price = Number(r.unit_price)
        if (!r.clinic_id || !r.product_id || !(price > 0)) { p.bad++; continue }
        const key = r.clinic_id + "|" + r.product_id
        if (seen.has(key)) { p.bad++; continue }
        seen.add(key)
        if (!clinicSet.has(r.clinic_id)) { p.noClinic++; continue }
        if (!productSet.has(r.product_id)) { p.noProduct++; continue }
        const row: Price = { clinic_id: r.clinic_id, product_id: r.product_id, unit_price: price, note: r.note || null, last_sold_at: r.last_sold_at || null, updated_at: r.updated_at || null }
        if (!curMap.has(key)) p.add.push(row)
        else if (curMap.get(key) === price) p.same++
        else p.diff.push({ row, current: curMap.get(key)! })
      }
      setPlan(p)
    } catch (e) { setMsg("❌ ファイルを読めませんでした: " + (e as Error).message) }
    setBusy(false)
  }

  async function doImport() {
    if (!plan) return
    const targets: Price[] = [...plan.add, ...(overwrite ? plan.diff.map(d => d.row) : [])]
    if (targets.length === 0) { setMsg("入れるものが、ありません"); return }
    if (!confirm(`価格の記憶を ${plan.add.length}件 追加します。` + (overwrite ? `\nすでにある ${plan.diff.length}件 は、CSV の価格で上書きします。` : `\nすでにある ${plan.diff.length}件（価格が違う）は、そのまま残します。`) + "\n\n入れる前に、いまの記憶を、バックアップとして、ダウンロードします。\nよろしいですか？")) return
    setBusy(true); setMsg("")
    try {
      const n = await exportAll()   // バックアップ（入れる前の状態）
      const now = new Date().toISOString()
      let done = 0
      for (let i = 0; i < targets.length; i += 500) {
        const chunk = targets.slice(i, i + 500).map(t => ({ clinic_id: t.clinic_id, product_id: t.product_id, unit_price: t.unit_price, note: t.note, last_sold_at: t.last_sold_at || now, updated_at: now }))
        const { error } = await supabase.from("clinic_prices").upsert(chunk, { onConflict: "clinic_id,product_id" })
        if (error) throw new Error(`${done}件まで入れたところで、止まりました: ${error.message}`)
        done += chunk.length
      }
      await logOp("価格の記憶を取り込み", { entity: "clinic_prices", detail: { file: fileName, added: plan.add.length, overwritten: overwrite ? plan.diff.length : 0, backup_rows: n } })
      setMsg(`✅ ${done}件を入れました（バックアップ ${n}件は、ダウンロードのフォルダにあります）`)
      setPlan(null)
    } catch (e) { setMsg("❌ " + (e as Error).message) }
    setBusy(false)
  }

  const btn = "px-4 py-2 rounded text-sm font-bold disabled:opacity-50"
  return (
    <div className="max-w-3xl mx-auto space-y-5">
      <div>
        <h1 className="text-xl font-bold text-gray-900">価格の記憶の、書き出し・取り込み</h1>
        <p className="text-sm text-gray-500 mt-1">医院ごとの、商品の販売価格の記憶（clinic_prices）を、CSV で書き出し、別のデータベースへ取り込みます。</p>
      </div>

      <section className="bg-white border border-gray-200 rounded-lg p-4 space-y-2">
        <h2 className="font-bold text-gray-800">① 書き出す（いま開いているデータベースから）</h2>
        <p className="text-sm text-gray-600">本番の画面で押すと、本番の価格の記憶が、CSV になります。何も、書き換えません。</p>
        <button onClick={doExport} disabled={busy} className={`${btn} bg-blue-600 text-white`}>価格の記憶を、CSVで書き出す</button>
      </section>

      <section className="bg-white border border-gray-200 rounded-lg p-4 space-y-3">
        <h2 className="font-bold text-gray-800">② 取り込む（いま開いているデータベースへ）</h2>
        <p className="text-sm text-gray-600">箱の画面で、①で書き出した CSV を、選びます。入れる前に、件数を確認できます。</p>
        <input type="file" accept=".csv,text/csv" disabled={busy} onChange={e => onFile(e.target.files?.[0] || null)} className="text-sm" />

        {plan && (
          <div className="border border-gray-200 rounded p-3 space-y-2 text-sm">
            <p className="font-bold">CSV：{plan.total}件</p>
            <ul className="space-y-0.5">
              <li>➕ <b>追加できる</b>：{plan.add.length}件</li>
              <li>＝ すでにあり、同じ価格：{plan.same}件</li>
              <li>≠ すでにあり、<b>価格が違う</b>：{plan.diff.length}件</li>
              <li className="text-gray-500">× この環境に、医院がない：{plan.noClinic}件</li>
              <li className="text-gray-500">× この環境に、商品がない：{plan.noProduct}件</li>
              <li className="text-gray-500">× 読めない行・重複：{plan.bad}件</li>
            </ul>
            {plan.diff.length > 0 && (
              <label className="flex items-start gap-2 text-gray-700">
                <input type="checkbox" checked={overwrite} onChange={e => setOverwrite(e.target.checked)} className="mt-1" />
                <span>価格が違う {plan.diff.length}件も、CSV の価格で上書きする（チェックしないと、いまの価格を残します）</span>
              </label>
            )}
            <button onClick={doImport} disabled={busy || (plan.add.length === 0 && !(overwrite && plan.diff.length > 0))} className={`${btn} bg-emerald-600 text-white`}>
              {overwrite ? plan.add.length + plan.diff.length : plan.add.length}件を、取り込む
            </button>
          </div>
        )}
      </section>

      {busy && <p className="text-sm text-gray-500">処理しています…</p>}
      {msg && <p className="text-sm font-bold whitespace-pre-wrap">{msg}</p>}
    </div>
  )
}
