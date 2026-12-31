"use client"

import { Suspense, useEffect, useMemo, useRef, useState } from "react"
import { romajiToKatakana, romajiAlt } from "@/lib/romaji"
import { useRouter, useSearchParams } from "next/navigation"
import { safeFrom } from "@/lib/back-to"
import { nextAutoCode } from "@/lib/product-code"
import { clearScanList } from "@/lib/scan-list"
import Link from "next/link"
import { supabase, fetchAll } from "@/lib/supabase"
import { fmtYen, parseDbDate } from "@/lib/invoice"
import { toast } from "@/lib/toast"
import { fetchAllClinicPrices, makeClinicPriceMap, clinicPriceKey, bulkUpsertClinicPrices, defaultSellPrice, type ClinicPrice } from "@/lib/pricing"
import ManagedBadge from "@/app/components/ManagedBadge"
import { forceAddOrderItemToPool } from "@/lib/po-pool"
import { reserveOrderStock } from "@/lib/order-stock"

export default function NewOrderPageWrapper() {
  return (
    <Suspense fallback={<p className="text-gray-400 text-center py-12">読み込み中…</p>}>
      <NewOrderPage />
    </Suspense>
  )
}

type Clinic = { id: string; name: string; corporate_name?: string | null; clinic_code?: string | null; price_mode?: string | null; price_rate?: number | null }
type Product = { id: string; name: string; product_code: string | null; price: number | null; cost?: number | null; stock: number | null; stock_managed?: boolean | null; manufacturer?: string | null; category?: string | null; location?: string | null }
type Row = { product_id: string | null; product_name: string; quantity: number; price: number; note?: string; lot?: string; arrange?: "stock" | "order"; orderQty?: number }
type RecentOrder = { id: string; clinic_id: string; created_at: string; total_price: number; delivery_number: string | null }
type ProductHistory = { product_id: string | null; product_name: string; last_price: number; last_ordered_at: string; times: number }

const SALES_REP_KEY = "denthub:sales_rep"
const RECENT_CLINIC_KEY = "denthub:recent_clinic"
const DRAFT_KEY = "denthub:order_draft"
const AUTO_PROCESS_KEY = "denthub:auto_process"

// 半角・全角・カナ・ひらがな・大文字小文字を統一して検索可能にする
function nfkc(s: string) { return String(s || "").normalize("NFKC").toLowerCase() }
function kata(s: string) { return s.replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60)) }
function searchKey(s: string) { return kata(nfkc(s)) }

// Enter で次の入力へ移るための目印（data-f）。画面に出ている方（PC かスマホ）にだけ移る
function focusField(field: "name" | "qty" | "price", row: number) {
  const el = Array.from(document.querySelectorAll<HTMLInputElement>(`input[data-f="${field}-${row}"]`)).find(x => x.offsetParent !== null)
  el?.focus()
}

function NumInput({ value, onChange, className, step, field, onEnter }: { value: number; onChange: (n: number) => void; className?: string; step?: number; field?: string; onEnter?: () => void }) {
  const [text, setText] = useState(String(value ?? 0))
  const focused = useRef(false)
  useEffect(() => { if (!focused.current && Number(text) !== Number(value ?? 0)) setText(String(value ?? 0)) }, [value])   // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input type="text" inputMode="decimal" autoComplete="off" value={text} className={className}
      data-f={field}
      onKeyDown={e => { if (onEnter && e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); onEnter() } if (step && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); const n = Math.max(0, Number(value || 0) + (e.key === "ArrowUp" ? step : -step)); setText(String(n)); onChange(n) } }}
      onFocus={e => { focused.current = true; e.target.select() }}
      onBlur={() => { focused.current = false; setText(String(value ?? 0)) }}
      onChange={e => {
        const t = e.target.value.normalize("NFKC").replace(/[^\d.]/g, "")
        setText(t)
        const n = Number(t)
        onChange(t !== "" && t !== "." && Number.isFinite(n) ? n : 0)
      }} />
  )
}

function NewOrderPage() {
  const router = useRouter()
  const search = useSearchParams()
  const backTo = safeFrom(search.get("from")) || "/admin/orders"   // 来た画面があれば、保存・キャンセルのあと、そこへ戻る
  const copyFromId = search.get("copy") // 過去注文コピー
  const initialClinicId = search.get("clinic")
  // 紙・電話などデントハブ未入力で受けた注文を後から登録し、納品書を発行するモード
  const paperMode = search.get("mode") === "paper"
  const prefillItems = search.get("items") // "商品ID:数量;商品ID:数量"

  const [clinics, setClinics] = useState<Clinic[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [recentOrders, setRecentOrders] = useState<RecentOrder[]>([])
  const [clinicQuery, setClinicQuery] = useState("")
  const [clinicId, setClinicId] = useState("")
  const [rows, setRows] = useState<Row[]>([{ product_id: null, product_name: "", quantity: 1, price: 0 }])
  const [status, setStatus] = useState<string>(paperMode ? "納品済み" : "注文受付")
  const [deductStock, setDeductStock] = useState(true)
  // 保存と同時に受注処理もする（準備中にして、「発注する」の行を発注プールへ入れる）。在庫の数字はあてにならないので、手配は行ごとに選ぶ
  const [autoProcess, setAutoProcess] = useState(false)
  // コードのない商品（手入力の行）を、商品として登録する。コードは「9999＋6桁の連番」で、自動で付ける
  const [reg, setReg] = useState<{ idx: number; name: string; maker: string; cost: string; price: string; supplierId: string; noStock: boolean } | null>(null)
  const [regBusy, setRegBusy] = useState(false)
  // 同じ名前・似た名前の商品が、すでにあるとき、その一覧（登録の前に、確認する）
  const [regDup, setRegDup] = useState<Product[] | null>(null)
  const [suppliers, setSuppliers] = useState<{ id: string; name: string }[]>([])
  async function openReg(idx: number) {
    const r = rows[idx]
    setRegDup(null)
    setReg({ idx, name: r.product_name.trim(), maker: "", cost: "", price: String(r.price || ""), supplierId: "", noStock: false })
    if (suppliers.length === 0) {
      const { data } = await supabase.from("suppliers").select("id,name").order("name").limit(5000)
      setSuppliers((data as { id: string; name: string }[]) || [])
    }
  }
  const normName = (t: string) => searchKey(t).replace(/[\s・\-－ー()（）]/g, "")
  async function submitReg(force = false) {
    if (!reg) return
    if (!reg.name.trim()) { alert("商品名を入力してください"); return }
    setRegBusy(true)
    try {
      // 同じ名前・似た名前の商品が、すでにないか確認する（見つかったら、一覧を出して、使うか、それでも登録するかを選ぶ）
      if (!force) {
        const tokens = reg.name.trim().split(/[\s　]+/).filter(Boolean).slice(0, 3).map(t => searchKey(t).replace(/[%,]/g, ""))
        let q = supabase.from("products").select("id,name,product_code,price,cost,stock,stock_managed,manufacturer,category,location")
        for (const t of tokens) q = q.ilike("search_key", `%${t}%`)
        const { data: found } = await q.order("name").limit(20)
        const list = (found as Product[]) || []
        const me = normName(reg.name)
        const sorted = [...list].sort((a, b) => Number(normName(b.name) === me) - Number(normName(a.name) === me))
        if (sorted.length > 0) { setRegDup(sorted); setRegBusy(false); return }
      }
      let created: Product | null = null
      let lastErr = ""
      for (let attempt = 0; attempt < 3 && !created; attempt++) {
        const code = await nextAutoCode(attempt)
        const payload: Record<string, unknown> = {
          name: reg.name.trim(), product_code: code,
          manufacturer: reg.maker.trim() || null,
          cost: Number(reg.cost) || null, price: Number(reg.price) || null,
          stock: 0, active: true, stock_managed: !reg.noStock,
          default_supplier_id: reg.supplierId || null,
        }
        const { data, error } = await supabase.from("products").insert(payload).select("id,name,product_code,price,cost,stock,stock_managed,manufacturer,category,location").single()
        if (error) lastErr = error.message
        else created = data as Product
      }
      if (!created) { alert("商品の登録に失敗しました: " + lastErr); return }
      setProducts(prev => [...prev, created as Product])
      updateRow(reg.idx, { product_id: created.id, product_name: created.name })
      setReg(null)
      setRegDup(null)
      alert("商品として登録しました（コード: " + created.product_code + "）")
    } catch (e) {
      alert("商品の登録に失敗しました: " + (e as Error).message)
    } finally {
      setRegBusy(false)
    }
  }
  const [stockById, setStockById] = useState<Map<string, { stock: number; managed: boolean }>>(new Map())
  const [backfill, setBackfill] = useState(false) // 過去分をまとめて登録する（納品書は開かず続けて入力）
  const [savedMsg, setSavedMsg] = useState("")
  const [deliveredDate, setDeliveredDate] = useState(() => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10))
  const [note, setNote] = useState("")
  // 注文番号を手で入れる（本番で受けた注文を、同じ番号で入れ直すときなど）。空欄なら、自動で作る
  const [manualNo, setManualNo] = useState("")
  const [prodLoading, setProdLoading] = useState(false)
  // 本番の注文番号から、明細を読み込んで行に入れる
  async function loadFromProd() {
    const no = manualNo.normalize("NFKC").trim().replace(/[ 　\t]+/g, "")
    if (!no) return
    const hasRows = rows.some(r => r.product_name)
    if (hasRows && !confirm("いま入っている行を、本番の注文の明細で置き換えます。よろしいですか？")) return
    setProdLoading(true)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      const res = await fetch(`/api/admin/prod-order?no=${encodeURIComponent(no)}`, { headers: { Authorization: `Bearer ${session?.access_token ?? ""}` } })
      const j = await res.json()
      if (!res.ok) { alert(j.error || "読み込みに失敗しました"); return }
      const got = (j.rows || []) as Row[]
      if (got.length === 0) { alert("本番の注文に、明細がありません"); return }
      setManualNo(no)
      setRows(got.map(r => ({ product_id: r.product_id, product_name: r.product_name, quantity: Number(r.quantity) || 1, price: Number(r.price) || 0, note: r.note })))
      if (j.clinicId && !clinicId) { setClinicId(j.clinicId); setClinicQuery(j.clinicName || "") }
      if (j.note && !note) setNote(j.note)
      const missing = got.filter(r => !r.product_id).map(r => r.product_name)
      const msgs = [`${got.length}行を読み込みました。`]
      if (j.clinicName && !j.clinicId) msgs.push(`医院「${j.clinicName}」は、箱で見つからなかったので、選んでください。`)
      if (missing.length) msgs.push(`箱の商品に結び付けられなかった行があります（名前だけ入っています）: ${missing.join("、")}`)
      alert(msgs.join(" / "))
    } finally { setProdLoading(false) }
  }
  // 保存前の確認画面（null = 閉じている。true/false = 「保存して次の注文へ」かどうか）
  const [confirmNext, setConfirmNext] = useState<boolean | null>(null)
  const [salesRep, setSalesRep] = useState("")
  const [saving, setSaving] = useState(false)
  const [showRecent, setShowRecent] = useState(false)
  const [productHistory, setProductHistory] = useState<ProductHistory[]>([])
  const [showHistory, setShowHistory] = useState(false)
  const [historySearch, setHistorySearch] = useState("")
  const [productSearch, setProductSearch] = useState("")
  const [showProductPicker, setShowProductPicker] = useState<number | null>(null)
  const [inlineOpenIdx, setInlineOpenIdx] = useState<number | null>(null)
  const [showClinicPicker, setShowClinicPicker] = useState(false)
  const [clinicSearchInPicker, setClinicSearchInPicker] = useState("")
  // 医院別価格マスタ（pickProduct 時の単価自動補完に使う）
  const [clinicPrices, setClinicPrices] = useState<ClinicPrice[]>([])
  const clinicPriceMap = useMemo(() => makeClinicPriceMap(clinicPrices), [clinicPrices])

  // 初期ロード: 営業マン名を localStorage から復元
  useEffect(() => {
    if (typeof window === "undefined") return
    setSalesRep(localStorage.getItem(SALES_REP_KEY) || "")
  }, [])

  useEffect(() => {
    (async () => {
      const [c, cp] = await Promise.all([
        (async () => { const r = await supabase.from("clinics").select("id,name,corporate_name,clinic_code,price_mode,price_rate").order("name").limit(50000); return r.error ? await supabase.from("clinics").select("id,name,corporate_name,clinic_code").order("name").limit(50000) : r })(),   // 価格の決め方の欄が、まだ無いデータベースでも、医院を読めるように
        fetchAllClinicPrices(),  // 医院別価格マスタ
      ])
      const p: Product[] = []   // 商品は読み込まない（検索で取得し、products に溜める）
      setClinics((c.data as Clinic[]) || [])
      setClinicPrices(cp)

      // 過去注文コピー処理
      if (copyFromId) {
        const { data: srcOrder } = await supabase.from("orders").select("*").eq("id", copyFromId).single()
        const { data: srcItems } = await supabase.from("order_items").select("*").eq("order_id", copyFromId)
        if (srcOrder) {
          setClinicId(srcOrder.clinic_id)
          const cl = (c.data as Clinic[] | null)?.find(x => x.id === srcOrder.clinic_id)
          if (cl) setClinicQuery(cl.name)
        }
        if (srcItems && srcItems.length > 0) {
          setRows(srcItems.map((it: any) => ({
            product_id: it.product_id,
            product_name: it.product_name || "",
            quantity: Number(it.quantity || 1),
            price: Number(it.price || 0),
          })))
        }
      } else if (prefillItems) {
        // 仕入登録画面からの引き継ぎ（医院は未定のため標準価格を初期値にする）
        const pmap = new Map(((p as Product[]) || []).map(x => [x.id, x]))
        // 全商品の読み込みが途中で失敗・欠けた場合（回線が遅いスマホなど）でも、引き継いだ商品を取りこぼさないよう、
        // 引き継ぎ対象の商品はIDで直接取得して補う
        const wantIds = prefillItems.split(";").map(x => x.split(":")[0]).filter(Boolean)
        const missing = wantIds.filter(id => !pmap.has(id))
        if (missing.length > 0) {
          const { data: extra } = await supabase.from("products")
            .select("id,name,product_code,price,cost,stock,manufacturer,category,location").in("id", missing)
          ;((extra as Product[]) || []).forEach(x => pmap.set(x.id, x))
          if (extra && extra.length > 0) setProducts(prev => [...prev, ...(extra as Product[]).filter(x => !prev.some(y => y.id === x.id))])
        }
        const rowsFromParam: Row[] = []
        // 医院が指定されているとき（過去実績画面からの注文）は、医院別単価 → 指定単価(3つ目の値) → 標準価格の順で単価を決める
        const cpmap = makeClinicPriceMap(cp)
        for (const s of prefillItems.split(";")) {
          const [pid, q, pr] = s.split(":")
          const prod = pmap.get(pid)
          if (prod) {
            const clinicPrice = initialClinicId ? cpmap.get(clinicPriceKey(initialClinicId, prod.id)) : undefined
            const price = clinicPrice !== undefined ? clinicPrice : (pr && Number(pr) > 0 ? Number(pr) : Number(prod.price || 0))
            rowsFromParam.push({ product_id: prod.id, product_name: prod.name, quantity: Number(q) || 1, price })
          }
        }
        if (rowsFromParam.length > 0) setRows(rowsFromParam)
        if (rowsFromParam.length < wantIds.length) alert(`引き継いだ商品のうち ${wantIds.length - rowsFromParam.length} 件は、商品が見つからず追加できませんでした。`)
        const recent = initialClinicId ? initialClinicId : (typeof window !== "undefined" ? localStorage.getItem(RECENT_CLINIC_KEY) : null)
        if (recent) {
          const cl = (c.data as Clinic[] | null)?.find(x => x.id === recent)
          if (cl) { setClinicId(cl.id); setClinicQuery(cl.name) }
        }
      } else if (initialClinicId) {
        setClinicId(initialClinicId)
        const cl = (c.data as Clinic[] | null)?.find(x => x.id === initialClinicId)
        if (cl) setClinicQuery(cl.name)
      } else {
        // 直近選択した医院を復元
        const recent = typeof window !== "undefined" ? localStorage.getItem(RECENT_CLINIC_KEY) : null
        if (recent) {
          const cl = (c.data as Clinic[] | null)?.find(x => x.id === recent)
          if (cl) { setClinicId(cl.id); setClinicQuery(cl.name) }
        }
      }
    })()
  }, [copyFromId, initialClinicId])

  // 医院IDが決まったらその医院の最近の注文を取得（コピー候補表示用）
  useEffect(() => {
    if (!clinicId) { setRecentOrders([]); return }
    (async () => {
      const { data } = await supabase
        .from("orders")
        .select("id,clinic_id,created_at,total_price,delivery_number")
        .eq("clinic_id", clinicId)
        .order("created_at", { ascending: false })
        .limit(8)
      setRecentOrders((data as RecentOrder[]) || [])
    })()
  }, [clinicId])

  // 医院別の商品注文履歴（過去に何を注文したか商品単位で振り返れるようにする）
  useEffect(() => {
    if (!clinicId) { setProductHistory([]); return }
    (async () => {
      const { data: pastOrders } = await supabase
        .from("orders")
        .select("id,created_at")
        .eq("clinic_id", clinicId)
        .order("created_at", { ascending: false })
        .limit(300)
      const orderIds = (pastOrders || []).map((o: any) => o.id)
      if (orderIds.length === 0) { setProductHistory([]); return }
      const createdAtById = new Map((pastOrders || []).map((o: any) => [o.id, o.created_at]))
      const { data: pastItems } = await supabase
        .from("order_items")
        .select("order_id,product_id,product_name,price")
        .in("order_id", orderIds)
        .limit(5000)
      const byKey = new Map<string, ProductHistory>()
      ;(pastItems || []).forEach((it: any) => {
        const key = it.product_id || `name:${it.product_name}`
        const orderedAt = createdAtById.get(it.order_id) || ""
        const existing = byKey.get(key)
        if (!existing) {
          byKey.set(key, {
            product_id: it.product_id || null,
            product_name: it.product_name || "(商品名なし)",
            last_price: Number(it.price || 0),
            last_ordered_at: orderedAt,
            times: 1,
          })
        } else {
          existing.times += 1
          if (orderedAt > existing.last_ordered_at) {
            existing.last_ordered_at = orderedAt
            existing.last_price = Number(it.price || 0)
          }
        }
      })
      const list = Array.from(byKey.values()).sort((a, b) => b.last_ordered_at.localeCompare(a.last_ordered_at))
      setProductHistory(list)
    })()
  }, [clinicId])

  const clinicByName = useMemo(() => {
    const m = new Map<string, Clinic>()
    clinics.forEach(c => m.set(c.name, c))
    return m
  }, [clinics])

  const productById = useMemo(() => new Map(products.map(p => [p.id, p])), [products])

  // 商品ピッカー: NFKC + カタカナ統一で検索
  // 自社管理在庫の商品は、同名・類似商品が並ぶ中で選び間違えないよう検索結果の先頭に出す
  const isManaged = (p: Product) => p.location === "自社管理"
  const PCOLS = "id,name,product_code,price,cost,stock,stock_managed,manufacturer,category,location"
  const [searchResults, setSearchResults] = useState<Product[]>([])
  const searchSeq = useRef(0)
  const searchActive = showProductPicker !== null || inlineOpenIdx !== null
  useEffect(() => {
    if (!searchActive) return
    const seq = ++searchSeq.current
    const t = setTimeout(async () => {
      const tokens = nfkc(productSearch).split(/\s+/).map(x => x.replace(/[%_]/g, "_")).filter(Boolean)   // 括弧は商品名・検索用の列に残っているので消さない
      let data: Product[] | null = null
      if (tokens.length === 0) {
        // 入力が無いときは、自社管理の商品を先頭に、名前順で50件
        const r = await supabase.from("products").select(PCOLS).order("location", { ascending: false, nullsFirst: false }).order("name").limit(50)
        data = r.error ? null : (r.data as Product[])
      } else {
        let q = supabase.from("products").select(PCOLS)
        for (const tk of tokens) q = q.ilike("search_key", `%${kata(tk).replace(/\s+/g, "")}%`)
        const r = await q.order("name").limit(50)
        if (!r.error) {
          data = r.data as Product[]
          // 数字で始まる検索は、コードの数字にも広く当たって50件からこぼれやすいので、名前・コードが「その文字で始まる」商品を先頭に足す
          if (/^[0-9]/.test(tokens[0])) {
            const head = tokens[0].replace(/[,()*]/g, "")
            const rp = await supabase.from("products").select(PCOLS).or(`name.ilike.${head}*,product_code.ilike.${head}*`).order("name").limit(50)
            if (!rp.error && rp.data?.length) {
              const rest = tokens.slice(1).map(tk => kata(tk).toLowerCase())
              const pre = (rp.data as Product[]).filter(x => {
                const key = kata(nfkc(`${x.name} ${x.product_code ?? ""} ${x.manufacturer ?? ""}`)).toLowerCase().replace(/\s+/g, "")
                return rest.every(tk => key.includes(tk))
              })
              const ids = new Set(pre.map(x => x.id))
              data = [...pre, ...data.filter(x => !ids.has(x.id))].slice(0, 50)
            }
          }
          // 日本語入力に切り替えず、ローマ字（wantafuto など）で打った場合も探せるように、カタカナに直した検索も行って足す
          const alt = tokens.map(tk => romajiToKatakana(tk) ?? tk)
          if (alt.some((x, i) => x !== tokens[i])) {
            let q2 = supabase.from("products").select(PCOLS)
            for (const tk of alt) q2 = q2.ilike("search_key", `%${kata(tk).replace(/\s+/g, "")}%`)
            const r2 = await q2.order("name").limit(50)
            if (!r2.error && r2.data?.length) {
              const have = new Set(data.map(x => x.id))
              data = [...data, ...(r2.data as Product[]).filter(x => !have.has(x.id))].slice(0, 50)
            }
          }
        }
        else {
          // 検索用の列がまだ無い場合の代替（素の部分一致）
          const raw0 = productSearch.trim().split(/\s+/)[0].replace(/[%,()]/g, "")   // 入力そのまま（半角カナ等）と、正規化したものの両方で探す
          const conds = Array.from(new Set([raw0, tokens[0].replace(/[,()]/g, "")])).flatMap(t => [`name.ilike.%${t}%`, `product_code.ilike.%${t}%`, `manufacturer.ilike.%${t}%`]).join(",")
          const r2 = await supabase.from("products").select(PCOLS).or(conds).order("name").limit(50)
          data = r2.error ? [] : (r2.data as Product[])
        }
      }
      if (seq !== searchSeq.current) return   // 古い検索結果は捨てる
      const list = data || []
      setSearchResults(list)
      setProducts(prev => { const have = new Set(prev.map(x => x.id)); const add = list.filter(x => !have.has(x.id)); return add.length ? [...prev, ...add] : prev })
    }, 220)
    return () => clearTimeout(t)
  }, [productSearch, searchActive])
  const filteredProducts = useMemo(
    () => [...searchResults].sort((a, b) => Number(isManaged(b)) - Number(isManaged(a))),
    [searchResults])

  function chooseClinic(c: Clinic) {
    setClinicId(c.id)
    setClinicQuery(c.name)
    setShowClinicPicker(false)
    setClinicSearchInPicker("")
    localStorage.setItem(RECENT_CLINIC_KEY, c.id)
    setTimeout(() => focusField("name", 0), 0)
  }

  function pickClinic(name: string) {
    setClinicQuery(name)
    const c = clinicByName.get(name)
    if (c) {
      setClinicId(c.id)
      if (typeof window !== "undefined") localStorage.setItem(RECENT_CLINIC_KEY, c.id)
    } else {
      setClinicId("")
    }
  }

  useEffect(() => {
    const need = Array.from(new Set(rows.map(r => r.product_id).filter(Boolean) as string[])).filter(id => !stockById.has(id))
    if (need.length === 0) return
    let alive = true
    ;(async () => {
      const { data } = await supabase.from("products").select("id,stock,stock_managed").in("id", need)
      if (!alive) return
      setStockById(prev => {
        const n = new Map(prev)
        for (const p of data || []) n.set(p.id, { stock: Number(p.stock || 0), managed: p.stock_managed !== false })
        return n
      })
    })()
    return () => { alive = false }
  }, [rows, stockById])

  // 手配の初期値: 在庫が足りていれば「在庫から出す」、足りない・商品が決まっていない・在庫管理しない商品は「発注する」
  function stockInfoOf(r: Row) { return r.product_id ? stockById.get(r.product_id) : undefined }
  function arrangeOf(r: Row): "stock" | "order" {
    if (r.arrange) return r.arrange
    const st = stockInfoOf(r)
    if (!st || !st.managed) return "order"
    return st.stock >= Number(r.quantity || 0) ? "stock" : "order"
  }
  function orderQtyOf(r: Row): number {
    if (r.orderQty != null) return r.orderQty
    const st = stockInfoOf(r)
    const q = Number(r.quantity || 0)
    if (!st || !st.managed) return q
    return st.stock >= q ? q : Math.max(1, q - Math.max(0, st.stock))
  }
  const showArrange = !paperMode && autoProcess
  // 「保存と同時に受注処理もする」は、前に選んだ状態を覚える
  useEffect(() => { if (localStorage.getItem(AUTO_PROCESS_KEY) === "1") setAutoProcess(true) }, [])

  function updateRow(idx: number, patch: Partial<Row>) {
    setRows(prev => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)))
  }

  // この医院の、商品ごとの前回の単価（価格の記憶が無い商品に使う）
  const lastPriceById = useMemo(() => new Map(productHistory.filter(h => h.product_id && h.last_price > 0).map(h => [h.product_id!, h])), [productHistory])
  // 記憶された価格と、前回の注文の単価の、新しい方を使う
  const updatedAtByKey = useMemo(() => new Map(clinicPrices.map(c => [clinicPriceKey(c.clinic_id, c.product_id), c.updated_at || ""])), [clinicPrices])
  const rememberedPrice = (productId: string) => {
    const key = clinicPriceKey(clinicId, productId)
    const saved = clinicPriceMap.get(key), last = lastPriceById.get(productId)
    if (last && (saved === undefined || Date.parse(last.last_ordered_at) > Date.parse(updatedAtByKey.get(key) || "1970-01-01"))) return last.last_price
    return saved
  }

  // 候補は、この医院が前に注文した商品を先に出す
  const orderedIds = useMemo(() => new Set(productHistory.map(h => h.product_id).filter(Boolean)), [productHistory])
  const suggestions = useMemo(() => [...filteredProducts].sort((a, b) => Number(orderedIds.has(b.id)) - Number(orderedIds.has(a.id))), [filteredProducts, orderedIds])
  const [activeSuggestion, setActiveSuggestion] = useState(0)
  useEffect(() => { setActiveSuggestion(0) }, [suggestions, inlineOpenIdx])

  function chooseSuggestion(idx: number, p: Product) {
    pickProduct(idx, p)
    setInlineOpenIdx(null)
    setTimeout(() => focusField("qty", idx), 0)
  }

  function onNameKey(e: React.KeyboardEvent<HTMLInputElement>, idx: number) {
    if (e.key === "F4") { e.preventDefault(); setShowProductPicker(idx); setProductSearch(rows[idx].product_name); return }
    if (e.nativeEvent.isComposing) return   // 日本語変換の確定の Enter は、選択にしない
    const open = inlineOpenIdx === idx && suggestions.length > 0
    if (open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault()
      const n = Math.min(suggestions.length - 1, Math.max(0, activeSuggestion + (e.key === "ArrowDown" ? 1 : -1)))
      setActiveSuggestion(n)
      document.getElementById(`sg-${idx}-${n}`)?.scrollIntoView({ block: "nearest" })
      return
    }
    if (e.key === "Enter") {
      e.preventDefault()
      if (open && rows[idx].product_name.trim() && !rows[idx].product_id) chooseSuggestion(idx, suggestions[activeSuggestion] || suggestions[0])
      else if (rows[idx].product_name.trim()) focusField("qty", idx)
    }
    if (e.key === "Escape") setInlineOpenIdx(null)
  }

  function nextRow(idx: number) {
    if (idx === rows.length - 1) addRow()
    setTimeout(() => focusField("name", idx + 1), 0)
  }

  function renderSuggestions(idx: number) {
    if (inlineOpenIdx !== idx) return null
    return (
      <div
        className="absolute left-0 right-0 z-30 bg-white border border-gray-200 rounded shadow-lg"
        style={{ top: "100%", marginTop: 2, maxHeight: 380, overflowY: "auto" }}
      >
        {suggestions.length === 0 ? (
          <div className="px-3 py-2 text-xs text-gray-400">該当商品なし（手入力として登録されます）</div>
        ) : (
          suggestions.map((p, n) => (
            <button
              key={p.id}
              id={`sg-${idx}-${n}`}
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={() => chooseSuggestion(idx, p)}
              className={"w-full text-left px-3 py-1.5 text-xs hover:bg-blue-50 border-b border-gray-50 last:border-b-0 block " + (n === activeSuggestion ? "bg-blue-50" : "")}
            >
              <div className="text-sm text-gray-900">{p.name}<ManagedBadge location={p.location} />{orderedIds.has(p.id) && <span className="ml-1 text-[11px] text-blue-600 font-bold">注文あり</span>}</div>
              <div className="text-gray-400">
                {p.product_code && <span className="mr-2">#{p.product_code}</span>}
                {p.manufacturer && <span className="mr-2">{p.manufacturer}</span>}
                {p.category && <span>{p.category}</span>}
              </div>
            </button>
          ))
        )}
      </div>
    )
  }

  // 医院を選んだ（変えた）とき、まだ手で直していない行（価格が、定価のまま、または 0）の価格を、その医院の決め方で入れ直す
  useEffect(() => {
    if (!clinicId) return
    const clinic = clinics.find(c => c.id === clinicId)
    setRows(prev => {
      let changed = false
      const next = prev.map(r => {
        if (!r.product_id) return r
        const p = products.find(x => x.id === r.product_id)
        if (!p) return r
        const untouched = Number(r.price) === 0 || Number(r.price) === Number(p.price || 0)
        if (!untouched) return r
        const np = defaultSellPrice(clinic, p, rememberedPrice(p.id))
        if (np === Number(r.price)) return r
        changed = true
        return { ...r, price: np }
      })
      return changed ? next : prev
    })
  }, [clinicId, clinics, clinicPriceMap, lastPriceById, products])

  function pickProduct(idx: number, p: Product) {
    // ★ 医院別単価マスタから優先取得 → 無ければ商品標準価格
    const clinicPrice = clinicId ? rememberedPrice(p.id) : undefined
    // その医院の記憶された価格・前回の単価 → 医院の「価格の決め方」による計算 → 定価、の順
    const finalPrice = defaultSellPrice(clinics.find(c => c.id === clinicId), p, clinicPrice)
    updateRow(idx, {
      product_id: p.id,
      product_name: p.name,
      price: finalPrice,
    })
    setShowProductPicker(null)
    setProductSearch("")
  }

  function addProductFromHistory(h: ProductHistory) {
    const clinicPrice = clinicId && h.product_id ? clinicPriceMap.get(clinicPriceKey(clinicId, h.product_id)) : undefined
    const price = (h.product_id ? rememberedPrice(h.product_id) : clinicPrice) ?? h.last_price
    const emptyIdx = rows.findIndex(r => !r.product_name)
    const patch: Partial<Row> = { product_id: h.product_id, product_name: h.product_name, price, quantity: 1 }
    if (emptyIdx >= 0) updateRow(emptyIdx, patch)
    else setRows(prev => [...prev, { product_id: h.product_id, product_name: h.product_name, price, quantity: 1 }])
  }

  function addRow() {
    setRows(prev => [...prev, { product_id: null, product_name: "", quantity: 1, price: 0 }])
  }

  function removeRow(idx: number) {
    setRows(prev => prev.length === 1
      ? [{ product_id: null, product_name: "", quantity: 1, price: 0 }]
      : prev.filter((_, i) => i !== idx)
    )
  }

  function clearAll() {
    if (!confirm("入力中の内容をすべてクリアしますか？")) return
    setRows([{ product_id: null, product_name: "", quantity: 1, price: 0 }])
    setNote("")
    setManualNo("")
    setStatus("注文受付")
  }

  const total = useMemo(
    () => rows.reduce((s, r) => s + Number(r.price || 0) * Number(r.quantity || 0), 0),
    [rows]
  )

  async function generateDeliveryNumber() {
    const now = new Date()
    const y = now.getFullYear()
    const m = String(now.getMonth() + 1).padStart(2, "0")
    const d = String(now.getDate()).padStart(2, "0")
    const dateStr = `${y}${m}${d}`
    // 当日件数 + ランダム3桁で衝突回避
    const { data } = await supabase
      .from("orders")
      .select("id")
      .gte("created_at", `${y}-${m}-${d}T00:00:00`)
      .lte("created_at", `${y}-${m}-${d}T23:59:59`)
    const count = (data?.length || 0) + 1
    const rand = Math.floor(Math.random() * 900) + 100
    return `DN-${dateStr}-${String(count).padStart(4, "0")}-${rand}`
  }

  async function copyFromRecent(orderId: string) {
    const { data: srcItems } = await supabase.from("order_items").select("*").eq("order_id", orderId)
    if (srcItems && srcItems.length > 0) {
      setRows(srcItems.map((it: any) => ({
        product_id: it.product_id,
        product_name: it.product_name || "",
        quantity: Number(it.quantity || 1),
        price: Number(it.price || 0),
      })))
      setShowRecent(false)
    }
  }

  // 紙注文モード: 納品済みで保存する場合、出荷準備と同じく在庫を出庫処理する。
  // （仕入登録で在庫に加算済みのため、引かないと帳簿上の在庫が実物よりも多くなってしまう）
  async function deductStockForOrder(orderId: string, slipNo: string) {
    const { data: its } = await supabase.from("order_items").select("id,product_id,quantity").eq("order_id", orderId)
    for (const it of its || []) {
      if (!it.product_id) continue
      const { data: p } = await supabase.from("products").select("stock,stock_managed").eq("id", it.product_id).single()
      if (p?.stock_managed === false) continue   // 「在庫管理しない」商品は、在庫を引かない
      const before = Number(p?.stock || 0)
      const after = before - Number(it.quantity)
      await supabase.from("products").update({ stock: after }).eq("id", it.product_id)
      try {
        await supabase.from("stock_movements").insert({
          product_id: it.product_id,
          movement_type: "出庫",
          quantity: -Number(it.quantity),
          before_stock: before,
          after_stock: after,
          ref_type: "order_item",
          ref_id: it.id,
          reason: slipNo,
        })
      } catch { /* 履歴テーブルが無い環境ではスキップ */ }
    }
  }

  async function finishSave(orderId: string, deliveryNumber: string, extraMsg = "", next = false) {
    if (backTo === "/admin/scan") clearScanList()   // 注文にできたので、スキャンの読み取りリストは空にする
    const willDeduct = paperMode && status === "納品済み" && deductStock
    if (willDeduct) await deductStockForOrder(orderId, deliveryNumber)
    if (paperMode && backfill && status === "納品済み") {
      // 医院・納品日・在庫設定は残し、明細だけ空にして次の伝票をすぐ入力できるようにする
      setSavedMsg(`✓ 登録しました：${clinicQuery}／納品日 ${deliveredDate}／${deliveryNumber}${willDeduct ? "（在庫を引きました）" : "（在庫は引いていません）"}`)
      setRows([{ product_id: null, product_name: "", quantity: 1, price: 0 }])
      setNote("")
    setManualNo("")
      setManualNo("")
      setSaving(false)
      if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" })
      return
    }
    if (next) {
      // 医院・担当は残し、明細とメモだけ空にして、続けて次の注文を入力できるようにする
      setSavedMsg(`✓ 保存しました：${clinicQuery}／${deliveryNumber}${extraMsg.replace(/\n/g, "　")}`)
      setRows([{ product_id: null, product_name: "", quantity: 1, price: 0 }])
      setNote("")
    setManualNo("")
      setManualNo("")
      setSaving(false)
      if (typeof window !== "undefined") window.scrollTo({ top: 0, behavior: "smooth" })
      return
    }
    const done = `注文を作成しました（${deliveryNumber}）${willDeduct ? "\n在庫を出庫処理しました。" : ""}${extraMsg}`
    // 失敗の知らせが混じるときは、読み終わるまで残す。ふつうは、数秒で消える通知にして、次の工程へのボタンを付ける
    if (/失敗|できません|ません。/.test(extraMsg)) alert(done)
    else toast("✅ " + done, showArrange && rows.some(r => (r.product_name || r.product_id) && arrangeOf(r) === "order") ? { href: "/admin/purchase-orders/pool", label: "次へ：発注プール" } : undefined)
    if (paperMode && status === "納品済み") router.push(`/admin/deliveries/print?ids=${orderId}`)
    else router.push(backTo)
  }

  async function save(next = false, confirmed = false) {
    if (!clinicId) { alert("医院を選択してください"); return }
    const validRows = rows.filter(r => r.product_name && Number(r.quantity) > 0)
    if (validRows.length === 0) { alert("商品を1行以上入力してください"); return }
    const typedNo = manualNo.normalize("NFKC").trim().replace(/[ 　\t]+/g, "")
    if (typedNo) {
      // 同じ番号の注文が、すでにあれば、止める（納品書・請求書で、二重になるのを防ぐ）
      const { data: dup } = await supabase.from("orders").select("id").eq("delivery_number", typedNo).limit(1)
      if (dup && dup.length > 0) { alert(`注文番号「${typedNo}」は、すでに使われています。別の番号にするか、空欄（自動）にしてください。`); return }
    }
    // 保存の前に、入力した内容を、同じ表の形で見せて、確認する（確認の画面で「この内容で保存」を押すと、confirmed=true で、もう一度ここに来る）
    if (!confirmed) { setConfirmNext(next); return }
    setConfirmNext(null)
    setSaving(true)
    if (typeof window !== "undefined") localStorage.setItem(SALES_REP_KEY, salesRep)

    const deliveryNumber = typedNo || await generateDeliveryNumber()
    // 保存と同時に受注処理もするとき（紙の登録モードでは使わない）は、準備中で保存する
    const processNow = showArrange && status === "注文受付"
    const orderInsert: Record<string, unknown> = {
      clinic_id: clinicId,
      status: processNow ? "準備中" : status,
      total_price: total,
      delivery_number: deliveryNumber,
    }
    // 新スキーマ: sales_rep / note / source / delivered_at
    if (salesRep) orderInsert.sales_rep = salesRep
    if (note) orderInsert.note = note
    orderInsert.source = "admin"
    if (status === "納品済み") {
      if (paperMode && deliveredDate) {
        // 過去の売りを後から登録する場合、売上は納品日で集計されるため実際の納品日を入れる
        const iso = new Date(`${deliveredDate}T12:00:00+09:00`).toISOString()
        orderInsert.delivered_at = iso
        orderInsert.created_at = iso
      } else {
        orderInsert.delivered_at = new Date().toISOString()
      }
    }

    const { data: order, error: orderError } = await supabase
      .from("orders")
      .insert([orderInsert])
      .select()
      .single()
    if (orderError || !order) {
      // 新スキーマ列が無い場合のフォールバック
      const { data: order2, error: e2 } = await supabase
        .from("orders")
        .insert([{ clinic_id: clinicId, status: processNow ? "準備中" : status, total_price: total, delivery_number: deliveryNumber }])
        .select()
        .single()
      if (e2 || !order2) {
        alert("注文作成エラー: " + (e2?.message || orderError?.message || ""))
        setSaving(false); return
      }
      const items = validRows.map((r, i) => ({
        order_id: order2.id, product_id: r.product_id, product_name: r.product_name,
        quantity: Number(r.quantity), price: Number(r.price), sort_no: i + 1,
        ...(r.note && r.note.trim() ? { note: r.note.trim() } : {}),
        ...(r.lot && r.lot.trim() ? { lot_number: r.lot.trim() } : {}),
      }))
      const { data: ins2, error: ie } = await supabase.from("order_items").insert(items).select("id")
      if (ie) { alert("明細エラー: " + ie.message); setSaving(false); return }
      // ★ 医院別単価マスタを学習
      await bulkUpsertClinicPrices(clinicId, validRows.map(r => ({ product_id: r.product_id, price: Number(r.price) })))
      const poolMsg2 = processNow ? await poolArranged(ins2 || [], order2.id) : ""
      await finishSave(order2.id, deliveryNumber, "\n※新スキーマ未適用のため、営業マン名等は保存されていません" + poolMsg2, next); return
    }

    const items = validRows.map((r, i) => ({
      order_id: order.id, product_id: r.product_id, product_name: r.product_name,
      quantity: Number(r.quantity), price: Number(r.price), sort_no: i + 1,
      ...(r.note && r.note.trim() ? { note: r.note.trim() } : {}),
      ...(r.lot && r.lot.trim() ? { lot_number: r.lot.trim() } : {}),
    }))
    const { data: ins, error: ie } = await supabase.from("order_items").insert(items).select("id")
    if (ie) { alert("明細エラー: " + ie.message); setSaving(false); return }

    // ★ 医院別単価マスタを最新価格で学習（次回同じ医院×商品はこの単価が自動補完される）
    await bulkUpsertClinicPrices(clinicId, validRows.map(r => ({ product_id: r.product_id, price: Number(r.price) })))

    const poolMsg = processNow ? await poolArranged(ins || [], order.id) : ""
    await finishSave(order.id, deliveryNumber, poolMsg, next)

    // 「発注する」を選んだ行を、発注プールへ入れる（注文の目印つき）。保存した明細は、入力した順に返る
    async function poolArranged(saved: { id: string }[], orderId: string): Promise<string> {
      let n = 0, undecided = 0
      const errs: string[] = []
      for (let i = 0; i < validRows.length; i++) {
        const r = validRows[i]
        const it = saved[i]
        if (!it || arrangeOf(r) !== "order") continue
        const q = orderQtyOf(r)
        if (!(q > 0)) continue
        const res = await forceAddOrderItemToPool(it.id, undefined, q)
        if (res.ok) { n++; if (res.supplierName === "仕入先未定") undecided++ }
        else errs.push(r.product_name + ": " + res.error)
      }
      let msg = n > 0 ? `\n発注プールに ${n}品 入れました。${undecided > 0 ? `（うち仕入先未定 ${undecided}品。発注プールで仕入先を設定してください）` : ""}` : "\n発注する商品は、ありません。"
      if (errs.length) msg += "\n⚠ 発注プールに入れられなかった商品: " + errs.join(" / ")
      // 受注処理も同時に行うので、「在庫から出す」行は、ここで在庫から引く（「発注する」行は引かない。入荷したときに割り当てる）
      const skip = saved.filter((_, i) => validRows[i] && arrangeOf(validRows[i]) === "order").map(x => x.id)
      const rs = await reserveOrderStock(orderId, "新規注文（在庫を確保）", skip)
      if (rs.reserved > 0) msg += `\n在庫から ${rs.reserved}品 引きました。`
      if (rs.errors.length) msg += "\n⚠ " + rs.errors.join(" / ")
      return msg
    }
  }

  return (
    <div className="space-y-3 pb-40">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h1 style={{ fontSize: 20, fontWeight: 800, color: "#111827" }}>
          新規注文
          <span className="ml-2 text-xs font-normal text-gray-400">医院を選び、商品を入力</span>
        </h1>
        <div className="flex items-center gap-2">
          <Link href="/admin/order-easy" className="px-3 py-1.5 rounded-lg text-sm font-bold text-white bg-emerald-600 hover:bg-emerald-700">かんたん画面にする</Link>
          <button onClick={clearAll} className="text-xs text-gray-500 hover:text-red-500 underline">クリア</button>
          <Link href={backTo} className="text-xs text-gray-500 underline">← 戻る</Link>
        </div>
      </div>

      {/* ヘッダ: 医院・営業マン・ステータス */}
      <div className="bg-white rounded-lg p-3 space-y-2" style={{ border: "1px solid #e8eaed" }}>
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
          <label className="sm:col-span-1 text-xs font-bold text-gray-700">医院</label>
          {/* 医院ピッカー: クリックでモーダル展開、検索可能 */}
          <button
            type="button"
            onClick={() => { setShowClinicPicker(true); setClinicSearchInPicker("") }}
            className="sm:col-span-6 px-3 py-2 border border-gray-200 rounded text-sm bg-white text-left hover:bg-blue-50 flex items-center justify-between"
          >
            <span className={clinicId ? "text-gray-900 font-bold" : "text-gray-400"}>
              {clinicId ? clinicQuery : "🔍 医院を選択（クリック）"}
            </span>
            <span className="text-gray-400 text-xs">▼</span>
          </button>
          <label className="sm:col-span-1 text-xs font-bold text-gray-700">担当</label>
          <input
            value={salesRep}
            onChange={e => setSalesRep(e.target.value)}
            placeholder="営業マン名"
            className="sm:col-span-2 px-3 py-2 border border-gray-200 rounded text-sm bg-white"
          />
          <select
            value={status}
            onChange={e => setStatus(e.target.value)}
            className="sm:col-span-2 px-2 py-2 border border-gray-200 rounded text-sm bg-white"
          >
            {["注文受付", "確認中", "準備中", "納品済み"].map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        </div>
        {!paperMode && status === "注文受付" && (
          <label className="flex items-center gap-1.5 text-xs text-gray-700">
            <input type="checkbox" checked={autoProcess} onChange={e => { setAutoProcess(e.target.checked); localStorage.setItem(AUTO_PROCESS_KEY, e.target.checked ? "1" : "0") }} />
            <span className="font-bold">保存と同時に受注処理もする</span>
            <span className="text-gray-500">（準備中で保存し、「発注する」にした行を、発注プールに入れます。在庫の数字は、目安として表示します）</span>
          </label>
        )}
        {savedMsg && (
          <div className="text-xs rounded px-3 py-2 bg-emerald-50 text-emerald-800 font-bold" style={{ border: "1px solid #86efac" }}>{savedMsg}</div>
        )}
        {paperMode && (
          <div className="text-xs rounded px-3 py-2 bg-amber-50 text-amber-900" style={{ border: "1px solid #fde68a" }}>
            <div className="font-bold mb-1">📝 紙・電話などで受けた注文の登録（納品書発行）</div>
            <div>デントハブに未入力だった注文を登録し、納品済みとして売上に計上します。保存すると納品書の印刷画面が開きます。</div>
            {status === "納品済み" && (
              <div className="mt-1.5 space-y-1">
                <label className="flex items-center gap-1.5 font-bold">
                  納品日
                  <input type="date" value={deliveredDate} onChange={e => setDeliveredDate(e.target.value)}
                    className="px-2 py-1 border border-amber-300 rounded bg-white font-normal" />
                  <span className="font-normal text-amber-800">※売上はこの日付で集計されます</span>
                </label>
                <label className="flex items-center gap-1.5 font-bold">
                  <input type="checkbox" checked={backfill} onChange={e => setBackfill(e.target.checked)} />
                  連続登録モード（納品書は開かず、続けて次の伝票を入力）
                  <span className="font-normal text-amber-800">※過去分をまとめて登録するとき用</span>
                </label>
                <label className="flex items-center gap-1.5 font-bold">
                  <input type="checkbox" checked={deductStock} onChange={e => setDeductStock(e.target.checked)} />
                  在庫から引く（出庫処理する）
                  <span className="font-normal text-amber-800">※仕入登録で在庫に加算済みならON／棚卸しで在庫数を入力済みの期間の売りならOFF</span>
                </label>
              </div>
            )}
          </div>
        )}
        {clinicId && recentOrders.length > 0 && (
          <div>
            <button onClick={() => setShowRecent(s => !s)} className="text-xs text-blue-600 hover:underline">
              {showRecent ? "▼" : "▶"} この医院の過去注文（{recentOrders.length}件）からコピー
            </button>
            {showRecent && (
              <div className="mt-2 space-y-1 bg-gray-50 p-2 rounded">
                {recentOrders.map(o => (
                  <button
                    key={o.id}
                    onClick={() => copyFromRecent(o.id)}
                    className="block w-full text-left text-xs px-2 py-1.5 bg-white border border-gray-200 rounded hover:bg-blue-50"
                  >
                    <span className="text-gray-500">{parseDbDate(o.created_at).toLocaleDateString("ja-JP")}</span>
                    <span className="ml-2 font-bold text-gray-700">{o.delivery_number || o.id.slice(0, 8)}</span>
                    <span className="ml-2 text-gray-600">{fmtYen(o.total_price)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        {clinicId && productHistory.length > 0 && (
          <div className="sm:hidden mt-1">
            <div className="text-[12px] font-bold text-gray-600 mb-1">⭐ よく注文する商品（タップで追加）</div>
            <div className="flex gap-2 overflow-x-auto pb-1" style={{ WebkitOverflowScrolling: "touch" }}>
              {productHistory.slice().sort((a, b) => b.times - a.times).slice(0, 12).map((h, idx) => (
                <button key={h.product_id || `chip-${idx}`} onClick={() => addProductFromHistory(h)}
                  className="shrink-0 rounded-full border border-emerald-300 bg-emerald-50 text-emerald-800 text-[13px] font-bold px-3"
                  style={{ minHeight: 40, maxWidth: 220 }} title={h.product_name}>
                  <span className="block truncate">＋ {h.product_name}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {clinicId && productHistory.length > 0 && (
          <div className="mt-1">
            <button onClick={() => setShowHistory(s => !s)} className="text-xs text-blue-600 hover:underline">
              {showHistory ? "▼" : "▶"} この医院の商品注文履歴から検索・追加（{productHistory.length}品目）
            </button>
            {showHistory && (
              <div className="mt-2 bg-gray-50 p-2 rounded">
                <input
                  lang="ja"
                  value={historySearch}
                  onChange={e => setHistorySearch(e.target.value)}
                  placeholder="🔍 商品名で絞り込み"
                  className="w-full px-2.5 py-1.5 border border-gray-200 rounded text-sm bg-white mb-2"
                />
                <div className="space-y-1" style={{ maxHeight: 260, overflowY: "auto" }}>
                  {productHistory
                    .filter(h => !historySearch || searchKey(h.product_name).includes(searchKey(historySearch)))
                    .slice(0, 100)
                    .map((h, idx) => (
                      <button
                        key={h.product_id || `${idx}-${h.product_name}`}
                        onClick={() => addProductFromHistory(h)}
                        className="block w-full text-left text-xs px-2 py-1.5 bg-white border border-gray-200 rounded hover:bg-blue-50"
                        title="クリックで注文行に追加"
                      >
                        <span className="font-bold text-gray-800">{h.product_name}</span>
                        <span className="ml-2 text-gray-500">
                          最終注文: {h.last_ordered_at ? new Date(h.last_ordered_at).toLocaleDateString("ja-JP") : "—"}
                        </span>
                        <span className="ml-2 text-gray-500">{h.times}回注文</span>
                        <span className="ml-2 text-gray-600">{fmtYen(h.last_price)}</span>
                      </button>
                    ))}
                  {productHistory.filter(h => !historySearch || searchKey(h.product_name).includes(searchKey(historySearch))).length === 0 && (
                    <p className="text-center text-gray-400 text-xs py-3">該当する商品履歴なし</p>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 商品行: PC table / モバイル card */}
      <div className="bg-white rounded-lg" style={{ border: "1px solid #e8eaed" }}>
        {/* PC: テーブル */}
        <table className="w-full text-sm hidden sm:table">
          <thead className="bg-gray-50">
            <tr style={{ fontSize: 12, fontWeight: 700 }} className="text-gray-500">
              <th className="px-2 py-2 text-left w-10">#</th>
              <th className="px-2 py-2 text-left">商品名</th>
              <th className="px-2 py-2 text-right w-32">数量</th>
              <th className="px-2 py-2 text-right w-28">単価</th>
              <th className="px-2 py-2 text-right w-28">金額</th>
              {showArrange && <th className="px-2 py-2 text-left w-44">手配</th>}
              <th className="px-2 py-2 w-12"></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, idx) => (
              <tr key={idx} className="border-t border-gray-100">
                <td className="px-2 py-1 text-xs text-gray-400">{idx + 1}</td>
                <td className="px-2 py-1" style={{ position: "relative" }}>
                  <div className="flex items-center gap-1">
                    <input lang="ja"
                      value={r.product_name}
                      onChange={e => { updateRow(idx, { product_name: e.target.value, product_id: (r.product_id && products.find(p => p.id === r.product_id)?.stock_managed === false) ? r.product_id : null }); setProductSearch(e.target.value); setInlineOpenIdx(idx) }}
                      onFocus={() => { setProductSearch(r.product_name); setInlineOpenIdx(idx) }}
                      onBlur={() => setTimeout(() => setInlineOpenIdx(o => (o === idx ? null : o)), 150)}
                      data-f={`name-${idx}`}
                      onKeyDown={e => onNameKey(e, idx)}
                      placeholder="商品名・コード・メーカーで検索 or 手入力（F4で商品マスタ検索）"
                      className="flex-1 px-2 py-1 border border-gray-200 rounded text-sm"
                    />
                    <button
                      onClick={() => { setShowProductPicker(idx); setProductSearch("") }}
                      className="px-2 py-1 text-xs bg-gray-100 hover:bg-gray-200 rounded"
                      title="商品マスタから選択"
                    >🔍</button>
                  </div>
                  {r.product_id && productById.get(r.product_id)?.manufacturer && (
                    <p className="text-xs text-gray-400 mt-0.5">［{productById.get(r.product_id)!.manufacturer}］</p>
                  )}
                  {!r.product_id && r.product_name.trim() && (
                    <button type="button" onClick={() => openReg(idx)} className="mt-0.5 text-[11px] text-blue-600 hover:underline" title="コードのない商品を、商品マスタに登録します（コードは自動で付きます）">＋ 商品として登録する（コード自動）</button>
                  )}
                  {renderSuggestions(idx)}
                  <div className="flex gap-1 mt-1">
                    <input value={r.lot || ""} onChange={e => updateRow(idx, { lot: e.target.value })}
                      placeholder="LOT番号"
                      className="w-32 px-2 py-0.5 border border-dashed border-gray-200 rounded text-xs text-gray-600 bg-gray-50" />
                    <input lang="ja" value={r.note || ""} onChange={e => updateRow(idx, { note: e.target.value })}
                      placeholder="この商品の備考（納品書・請求明細書に載ります）"
                      className="flex-1 px-2 py-0.5 border border-dashed border-gray-200 rounded text-xs text-gray-600 bg-gray-50" />
                  </div>
                </td>
                <td className="px-2 py-1">
                  <div className="flex items-stretch gap-0.5">
                    <button type="button" tabIndex={-1} onClick={() => updateRow(idx, { quantity: Math.max(0, Number(r.quantity || 0) - 1) })}
                      className="px-1.5 border border-gray-200 rounded bg-white text-gray-600 hover:bg-gray-100 font-bold" title="1つ減らす">−</button>
                    <NumInput value={r.quantity} step={1} field={`qty-${idx}`} onEnter={() => focusField("price", idx)}
                      onChange={n => updateRow(idx, { quantity: n })}
                      className="w-full min-w-0 px-1 py-1 border border-gray-200 rounded text-sm text-center" />
                    <button type="button" tabIndex={-1} onClick={() => updateRow(idx, { quantity: Number(r.quantity || 0) + 1 })}
                      className="px-1.5 border border-gray-200 rounded bg-white text-gray-600 hover:bg-gray-100 font-bold" title="1つ増やす">＋</button>
                  </div>
                </td>
                <td className="px-2 py-1">
                  <NumInput value={r.price} field={`price-${idx}`} onEnter={() => nextRow(idx)}
                    onChange={n => updateRow(idx, { price: n })}
                    className="w-full px-2 py-1 border border-gray-200 rounded text-sm text-right" />
                </td>
                <td className="px-2 py-1">
                  <NumInput value={Math.round(Number(r.price || 0) * Number(r.quantity || 0))}
                    onChange={n => { const q = Number(r.quantity || 0); if (q > 0) updateRow(idx, { price: Math.round((n / q) * 100) / 100 }); else updateRow(idx, { quantity: 1, price: n }) }}
                    className="w-full px-2 py-1 border border-gray-200 rounded text-sm text-right font-bold tabular-nums" />
                </td>
                {showArrange && (
                  <td className="px-2 py-1">
                    {(r.product_name || r.product_id) && (() => {
                      const st = stockInfoOf(r)
                      const arr = arrangeOf(r)
                      return (
                        <div className="space-y-1">
                          <div className="flex items-center gap-1">
                            <select value={arr} onChange={e => updateRow(idx, { arrange: e.target.value as "stock" | "order" })}
                              className={"px-1 py-1 border rounded text-xs " + (arr === "order" ? "border-orange-300 bg-orange-50 text-orange-800 font-bold" : "border-gray-200 bg-white")}>
                              <option value="stock">在庫から出す</option>
                              <option value="order">発注する</option>
                            </select>
                            <span className="text-[11px] text-gray-400 whitespace-nowrap">{!r.product_id ? "商品未選択" : st ? (st.managed ? `在庫 ${st.stock}` : "在庫管理なし") : ""}</span>
                          </div>
                          {arr === "order" && (
                            <div className="flex items-center gap-1 text-[11px] text-gray-500">発注数
                              <NumInput value={orderQtyOf(r)} step={1} onChange={n => updateRow(idx, { orderQty: n })} className="w-16 px-1 py-0.5 border border-gray-200 rounded text-xs text-center" />
                            </div>
                          )}
                        </div>
                      )
                    })()}
                  </td>
                )}
                <td className="px-2 py-1 text-center">
                  <button onClick={() => removeRow(idx)} className="text-gray-400 hover:text-red-500 text-sm">×</button>
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="bg-gray-50 border-t border-gray-200">
              <td colSpan={4} className="px-2 py-2 text-right text-xs font-bold text-gray-500">合計</td>
              <td className="px-2 py-2 text-right text-base font-bold text-gray-900 tabular-nums">{fmtYen(total)}</td>
              {showArrange && <td></td>}
              <td></td>
            </tr>
          </tfoot>
        </table>

        {/* モバイル: カード */}
        <div className="sm:hidden divide-y divide-gray-100">
          {rows.map((r, idx) => (
            <div key={idx} className="p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs text-gray-400 font-bold">商品 #{idx + 1}</span>
                <button onClick={() => removeRow(idx)} className="text-xs text-red-500">削除</button>
              </div>
              <div className="flex items-center gap-1" style={{ position: "relative" }}>
                <input lang="ja"
                  value={r.product_name}
                  onChange={e => { updateRow(idx, { product_name: e.target.value, product_id: (r.product_id && products.find(p => p.id === r.product_id)?.stock_managed === false) ? r.product_id : null }); setProductSearch(e.target.value); setInlineOpenIdx(idx) }}
                  onFocus={() => { setProductSearch(r.product_name); setInlineOpenIdx(idx) }}
                  onBlur={() => setTimeout(() => setInlineOpenIdx(o => (o === idx ? null : o)), 150)}
                  data-f={`name-${idx}`}
                      onKeyDown={e => onNameKey(e, idx)}
                  placeholder="商品名・コード・メーカーで検索"
                  className="flex-1 px-3 py-2 border border-gray-200 rounded text-base"
                />
                <button
                  onClick={() => { setShowProductPicker(idx); setProductSearch("") }}
                  className="px-3 py-2 text-base bg-gray-100 hover:bg-gray-200 rounded"
                >🔍</button>
                {renderSuggestions(idx)}
              </div>
              {r.product_id && productById.get(r.product_id)?.manufacturer && (
                <p className="text-xs text-gray-400 -mt-1">［{productById.get(r.product_id)!.manufacturer}］</p>
              )}
              {!r.product_id && r.product_name.trim() && (
                <button type="button" onClick={() => openReg(idx)} className="text-xs text-blue-600 underline text-left">＋ 商品として登録する（コード自動）</button>
              )}
              <input value={r.lot || ""} onChange={e => updateRow(idx, { lot: e.target.value })}
                placeholder="LOT番号"
                className="w-full px-3 py-2 border border-dashed border-gray-200 rounded text-sm text-gray-600 bg-gray-50" />
              <input lang="ja" value={r.note || ""} onChange={e => updateRow(idx, { note: e.target.value })}
                placeholder="この商品の備考（納品書・請求明細書に載ります）"
                className="w-full px-3 py-2 border border-dashed border-gray-200 rounded text-sm text-gray-600 bg-gray-50" />
              <div className="grid grid-cols-2 gap-2">
                <div className="col-span-2">
                  <label style={{ fontSize: 12 }} className="text-gray-500">数量</label>
                  <div className="flex items-center gap-2">
                    <button type="button" onClick={() => updateRow(idx, { quantity: Math.max(0, Number(r.quantity || 0) - 1) })}
                      className="rounded-lg border border-gray-300 bg-white text-xl font-bold" style={{ width: 52, height: 48 }}>−</button>
                    <input type="number" inputMode="numeric" value={r.quantity}
                      onChange={e => updateRow(idx, { quantity: Number(e.target.value) })}
                      className="flex-1 min-w-0 px-2 border border-gray-200 rounded-lg text-xl font-bold text-center" style={{ height: 48 }} min={0} />
                    <button type="button" onClick={() => updateRow(idx, { quantity: Number(r.quantity || 0) + 1 })}
                      className="rounded-lg border border-gray-300 bg-white text-xl font-bold" style={{ width: 52, height: 48 }}>＋</button>
                  </div>
                </div>
                <div>
                  <label style={{ fontSize: 12 }} className="text-gray-500">単価</label>
                  <NumInput value={r.price}
                    onChange={n => updateRow(idx, { price: n })}
                    className="w-full px-2 py-2 border border-gray-200 rounded text-base text-right" />
                </div>
                {showArrange && (r.product_name || r.product_id) && (() => {
                  const st = stockInfoOf(r)
                  const arr = arrangeOf(r)
                  return (
                    <div className="col-span-2 flex items-center gap-2 flex-wrap">
                      <label style={{ fontSize: 12 }} className="text-gray-500">手配</label>
                      <select value={arr} onChange={e => updateRow(idx, { arrange: e.target.value as "stock" | "order" })}
                        className={"px-2 py-2 border rounded text-sm " + (arr === "order" ? "border-orange-300 bg-orange-50 text-orange-800 font-bold" : "border-gray-200 bg-white")}>
                        <option value="stock">在庫から出す</option>
                        <option value="order">発注する</option>
                      </select>
                      <span className="text-xs text-gray-400">{!r.product_id ? "商品未選択" : st ? (st.managed ? `在庫 ${st.stock}` : "在庫管理なし") : ""}</span>
                      {arr === "order" && (
                        <span className="flex items-center gap-1 text-xs text-gray-500">発注数
                          <NumInput value={orderQtyOf(r)} step={1} onChange={n => updateRow(idx, { orderQty: n })} className="w-16 px-1 py-1.5 border border-gray-200 rounded text-sm text-center" />
                        </span>
                      )}
                    </div>
                  )
                })()}
                <div>
                  <label style={{ fontSize: 12 }} className="text-gray-500">金額</label>
                  <NumInput value={Math.round(Number(r.price || 0) * Number(r.quantity || 0))}
                    onChange={n => { const q = Number(r.quantity || 0); if (q > 0) updateRow(idx, { price: Math.round((n / q) * 100) / 100 }); else updateRow(idx, { quantity: 1, price: n }) }}
                    className="w-full px-2 py-2 border border-gray-200 rounded text-base text-right font-bold tabular-nums" />
                </div>
              </div>
            </div>
          ))}
          <div className="bg-gray-50 px-3 py-3 flex items-center justify-between">
            <span className="text-xs font-bold text-gray-500">合計</span>
            <span className="text-lg font-bold text-gray-900 tabular-nums">{fmtYen(total)}</span>
          </div>
        </div>

        <div className="p-2 border-t border-gray-100 bg-gray-50">
          <button onClick={addRow} className="w-full sm:w-auto px-3 py-2 sm:py-1.5 bg-white border border-gray-200 rounded text-sm hover:bg-gray-100">＋ 行を追加</button>
        </div>
      </div>

      {/* 注文番号（手入力・任意） */}
      <div className="bg-white rounded-lg p-3" style={{ border: "1px solid #e8eaed" }}>
        <label className="text-xs font-bold text-gray-700">注文番号（空欄なら、自動で作ります）</label>
        <input value={manualNo} onChange={e => setManualNo(e.target.value)}
          placeholder="例: DN-20261201-0014-117（本番の番号を、そのまま使うとき）"
          className="mt-1 w-full sm:w-96 px-3 py-2 border border-gray-200 rounded text-sm bg-white font-mono" />
        <button type="button" onClick={loadFromProd} disabled={prodLoading || !manualNo.trim()}
          className="mt-1 sm:ml-2 px-3 py-2 rounded text-sm font-bold text-white disabled:opacity-40" style={{ background: "#2563eb" }}>
          {prodLoading ? "読み込み中…" : "確認（本番の明細を読み込む）"}
        </button>
        <p className="text-[11px] text-gray-500 mt-1">同じ番号が、すでにあるときは、保存の前に、お知らせして止めます。「確認」を押すと、本番の同じ番号の注文の商品・数量・単価を、行に入れます（本番は読むだけです）。</p>
      </div>

      {/* メモ */}
      <div className="bg-white rounded-lg p-3" style={{ border: "1px solid #e8eaed" }}>
        <label className="text-xs font-bold text-gray-700">メモ（社内連絡・特記事項）</label>
        <textarea
          value={note}
          onChange={e => setNote(e.target.value)}
          rows={2}
          placeholder="例: 至急配達 / 段ボール厳重梱包 / 領収書同梱 等"
          className="mt-1 w-full px-3 py-2 border border-gray-200 rounded text-sm bg-white"
        />
      </div>

      {/* 保存 */}
      <div className="flex items-center justify-end gap-2 pt-2 sticky bottom-[72px] sm:bottom-2 z-20 bg-gray-50/90 backdrop-blur p-2 rounded-lg">
        <div className="sm:hidden mr-auto leading-tight">
          <div className="text-[11px] text-gray-500">合計</div>
          <div className="text-lg font-bold tabular-nums">{fmtYen(total)}</div>
        </div>
        <Link href={backTo} className="px-4 py-2 text-sm text-gray-600 hover:bg-gray-100 rounded">キャンセル</Link>
        {!paperMode && (
          <button
            onClick={() => save(true)}
            disabled={saving || !clinicId || rows.filter(r => r.product_name && r.quantity > 0).length === 0}
            className="px-4 py-3 sm:py-2 text-sm font-bold bg-white text-emerald-700 border border-emerald-600 rounded-lg hover:bg-emerald-50 disabled:opacity-50 disabled:cursor-not-allowed" style={{ minHeight: 48 }}
            title="保存して、同じ医院のまま、続けて次の注文を入力する"
          >
            {saving ? "保存中…" : "保存して次の注文へ"}
          </button>
        )}
        <button
          onClick={() => save()}
          disabled={saving || !clinicId || rows.filter(r => r.product_name && r.quantity > 0).length === 0}
          className="px-5 py-3 sm:py-2 text-sm font-bold bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:bg-gray-300 disabled:cursor-not-allowed" style={{ minHeight: 48 }}
        >
          {saving ? "保存中…" : paperMode && status === "納品済み" ? (backfill ? "✓ 登録して次へ" : "✓ 登録して納品書を発行") : "✓ 注文を作成"}
        </button>
      </div>

      {/* 保存前の確認（入力した内容を、同じ表の形で見せる） */}
      {confirmNext !== null && (() => {
        const vr = rows.filter(r => r.product_name && Number(r.quantity) > 0)
        const clinicName = clinics.find(c => c.id === clinicId)?.name || "(医院)"
        const typed = manualNo.normalize("NFKC").trim().replace(/[ 　\t]+/g, "")
        const zero = vr.filter(r => !(Number(r.price) > 0)).length
        const statusText = showArrange && status === "注文受付" ? "準備中（受注処理も同時に行います）" : status
        return (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: "rgba(0,0,0,0.45)" }}>
            <div className="bg-white rounded-lg shadow-xl w-full max-w-3xl max-h-[90vh] flex flex-col">
              <div className="px-4 py-3 border-b border-gray-100">
                <div className="font-bold text-gray-900">この内容で保存しますか？</div>
              </div>
              <div className="px-4 py-3 overflow-auto space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-sm">
                  <div><span className="text-gray-500 mr-2">医院</span><b>{clinicName}</b></div>
                  <div><span className="text-gray-500 mr-2">注文番号</span><span className="font-mono">{typed || "（自動で作ります）"}</span></div>
                  <div><span className="text-gray-500 mr-2">状態</span>{statusText}</div>
                  {salesRep && <div><span className="text-gray-500 mr-2">営業担当</span>{salesRep}</div>}
                  {paperMode && status === "納品済み" && deliveredDate && <div><span className="text-gray-500 mr-2">納品日</span>{deliveredDate}</div>}
                </div>
                <table className="w-full text-sm border border-gray-200">
                  <thead className="bg-gray-50 text-gray-600 text-xs">
                    <tr>
                      <th className="px-2 py-1.5 text-left w-8">#</th>
                      <th className="px-2 py-1.5 text-left">商品名</th>
                      <th className="px-2 py-1.5 text-right w-16">数量</th>
                      <th className="px-2 py-1.5 text-right w-24">単価</th>
                      <th className="px-2 py-1.5 text-right w-28">小計</th>
                    </tr>
                  </thead>
                  <tbody>
                    {vr.map((r, i) => {
                      const p0 = !(Number(r.price) > 0)
                      return (
                        <tr key={i} className={"border-t border-gray-100 " + (p0 ? "bg-amber-50" : "")}>
                          <td className="px-2 py-1.5 text-gray-400">{i + 1}</td>
                          <td className="px-2 py-1.5">
                            {r.product_name}
                            {r.note && r.note.trim() && <div className="text-[11px] text-gray-500">メモ: {r.note}</div>}
                          </td>
                          <td className="px-2 py-1.5 text-right tabular-nums">{Number(r.quantity)}</td>
                          <td className={"px-2 py-1.5 text-right tabular-nums " + (p0 ? "text-amber-700 font-bold" : "")}>{fmtYen(Number(r.price))}</td>
                          <td className="px-2 py-1.5 text-right tabular-nums font-bold">{fmtYen(Number(r.price) * Number(r.quantity))}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="border-t border-gray-200 bg-gray-50">
                      <td colSpan={4} className="px-2 py-2 text-right font-bold">合計（{vr.length}行）</td>
                      <td className="px-2 py-2 text-right text-base font-bold tabular-nums">{fmtYen(total)}</td>
                    </tr>
                  </tfoot>
                </table>
                {zero > 0 && <p className="text-sm font-bold text-amber-700">⚠ 単価が0円の行が {zero}行 あります（黄色の行）</p>}
                {note && note.trim() && <div className="text-sm"><span className="text-gray-500 mr-2">メモ</span>{note}</div>}
              </div>
              <div className="px-4 py-3 border-t border-gray-100 flex justify-end gap-2">
                <button onClick={() => setConfirmNext(null)} className="px-4 py-2 text-sm border border-gray-300 rounded-lg bg-white hover:bg-gray-50">戻って直す</button>
                <button onClick={() => { const n = confirmNext; save(n, true) }} disabled={saving}
                  className="px-5 py-2 text-sm font-bold bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-50">この内容で保存</button>
              </div>
            </div>
          </div>
        )
      })()}

      {/* 商品として登録 モーダル */}
      {reg && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: "rgba(0,0,0,0.4)" }}>
          <div className="bg-white rounded-lg shadow-xl w-full max-w-md p-4 space-y-3">
            <div className="font-bold text-gray-900">商品として登録する</div>
            <p className="text-xs text-gray-600">商品マスタに登録します。コードは「9999＋6桁の連番」（例: 9999007826）で、自動で付きます。登録すると、この行は、その商品に結びつきます（在庫・仕入先・売上の集計に使えます）。</p>
            <label className="block text-xs font-bold text-gray-700">商品名
              <input value={reg.name} onChange={e => setReg({ ...reg, name: e.target.value })} className="mt-1 w-full px-2 py-1.5 border border-gray-300 rounded text-sm font-normal" />
            </label>
            <label className="block text-xs font-bold text-gray-700">メーカー（任意）
              <input value={reg.maker} onChange={e => setReg({ ...reg, maker: e.target.value })} className="mt-1 w-full px-2 py-1.5 border border-gray-300 rounded text-sm font-normal" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block text-xs font-bold text-gray-700">仕入価格（任意）
                <input type="number" min={0} value={reg.cost} onChange={e => setReg({ ...reg, cost: e.target.value })} className="mt-1 w-full px-2 py-1.5 border border-gray-300 rounded text-sm text-right font-normal" />
              </label>
              <label className="block text-xs font-bold text-gray-700">定価（任意）
                <input type="number" min={0} value={reg.price} onChange={e => setReg({ ...reg, price: e.target.value })} className="mt-1 w-full px-2 py-1.5 border border-gray-300 rounded text-sm text-right font-normal" />
              </label>
            </div>
            <label className="block text-xs font-bold text-gray-700">仕入先（任意）
              <select value={reg.supplierId} onChange={e => setReg({ ...reg, supplierId: e.target.value })} className="mt-1 w-full px-2 py-1.5 border border-gray-300 rounded text-sm font-normal">
                <option value="">（あとで設定する）</option>
                {suppliers.map(sp => <option key={sp.id} value={sp.id}>{sp.name}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-1.5 text-xs text-gray-700">
              <input type="checkbox" checked={reg.noStock} onChange={e => setReg({ ...reg, noStock: e.target.checked })} />
              在庫管理しない商品（パソコン関係など）
            </label>
            {regDup && (
              <div className="rounded border border-amber-300 bg-amber-50 p-2 space-y-1">
                <div className="text-xs font-bold text-amber-900">
                  {regDup.some(p => normName(p.name) === normName(reg.name)) ? "同じ名前の商品が、すでにあります" : "似た名前の商品が、すでにあります"}（{regDup.length}件）
                </div>
                <div style={{ maxHeight: 180, overflowY: "auto" }} className="space-y-1">
                  {regDup.map(p => (
                    <div key={p.id} className="flex items-center gap-2 bg-white border border-amber-200 rounded px-2 py-1 text-xs">
                      <span className="flex-1">
                        {normName(p.name) === normName(reg.name) && <span className="mr-1 text-red-600 font-bold">同名</span>}
                        {p.name}<span className="text-gray-400 ml-1">{p.product_code ? `[${p.product_code}]` : "コードなし"}</span>
                      </span>
                      <button type="button" className="px-2 py-1 bg-emerald-600 text-white font-bold rounded hover:bg-emerald-700"
                        onClick={() => {
                          setProducts(prev => prev.some(x => x.id === p.id) ? prev : [...prev, p])
                          updateRow(reg.idx, { product_id: p.id, product_name: p.name })
                          setReg(null); setRegDup(null)
                        }}>この商品を使う</button>
                    </div>
                  ))}
                </div>
                <p className="text-[11px] text-amber-800">同じ商品なら、「この商品を使う」を押してください。違う商品なら、下の「それでも新規登録する」を押してください。</p>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button onClick={() => { setReg(null); setRegDup(null) }} disabled={regBusy} className="px-4 py-2 text-sm text-gray-600 bg-white border border-gray-200 rounded hover:bg-gray-50">キャンセル</button>
              <button onClick={() => submitReg(!!regDup)} disabled={regBusy} className="px-5 py-2 text-sm font-bold bg-blue-600 text-white rounded hover:bg-blue-700 disabled:bg-gray-300">{regBusy ? "確認中…" : regDup ? "それでも新規登録する" : "登録する"}</button>
            </div>
          </div>
        </div>
      )}

      {/* 医院ピッカー モーダル */}
      {showClinicPicker && (() => {
        const k = searchKey(clinicSearchInPicker)
        const k2 = romajiAlt(clinicSearchInPicker) ? searchKey(romajiAlt(clinicSearchInPicker)!) : ""   // ローマ字入力でもカタカナ名を探せるように
        const filteredClinics = !k ? clinics : clinics.filter(c => {
          const target = searchKey(`${c.name} ${c.corporate_name || ""} ${c.clinic_code || ""}`)
          return target.includes(k) || (!!k2 && target.includes(k2))
        })
        return (
          <div
            className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center p-2"
            onClick={() => setShowClinicPicker(false)}
          >
            <div
              className="bg-white rounded-t-2xl sm:rounded-lg w-full max-w-2xl max-h-[92vh] sm:max-h-[80vh] h-[88vh] sm:h-auto flex flex-col"
              onClick={e => e.stopPropagation()}
            >
              <div className="p-3 border-b border-gray-100">
                <h3 className="text-sm font-bold mb-2">🏥 医院を選択</h3>
                <input lang="ja" autoFocus
                  onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing && k && filteredClinics.length > 0) { e.preventDefault(); chooseClinic(filteredClinics[0]) } }}
                  value={clinicSearchInPicker}
                  onChange={e => setClinicSearchInPicker(e.target.value)}
                  placeholder="医院名・医院コード・法人名で検索（カナ/半角全角OK）"
                  className="w-full px-3 py-2 border border-gray-200 rounded text-sm"
                />
                <p style={{ fontSize: 12 }} className="text-gray-500 mt-1">{filteredClinics.length}/{clinics.length}件</p>
              </div>
              <div className="flex-1 overflow-y-auto">
                {filteredClinics.length === 0 ? (
                  <p className="p-6 text-center text-gray-400 text-sm">該当医院なし</p>
                ) : (
                  filteredClinics.map(c => (
                    <button
                      key={c.id}
                      onClick={() => chooseClinic(c)}
                      className={"w-full text-left px-3 py-3 sm:py-2 hover:bg-blue-50 border-b border-gray-100 " + (clinicId === c.id ? "bg-blue-100" : "")}
                    >
                      <p className="text-sm font-bold text-gray-900">{c.name}{c.clinic_code && <span className="text-xs font-normal text-gray-400 ml-1">#{c.clinic_code}</span>}</p>
                      {c.corporate_name && <p className="text-xs text-gray-500">{c.corporate_name}</p>}
                    </button>
                  ))
                )}
              </div>
              <div className="p-2 border-t border-gray-100 flex items-center justify-between">
                <Link href="/admin/clinics" className="text-xs text-gray-500 underline">医院マスタで追加 →</Link>
                <button onClick={() => setShowClinicPicker(false)} className="text-xs text-gray-500 underline">閉じる</button>
              </div>
            </div>
          </div>
        )
      })()}

      {/* 商品ピッカー モーダル */}
      {showProductPicker !== null && (
        <div
          className="fixed inset-0 bg-black/40 z-50 flex items-end sm:items-center justify-center p-2"
          onClick={() => setShowProductPicker(null)}
        >
          <div
            className="bg-white rounded-t-2xl sm:rounded-lg w-full max-w-2xl max-h-[92vh] sm:max-h-[80vh] h-[88vh] sm:h-auto flex flex-col"
            onClick={e => e.stopPropagation()}
          >
            <div className="p-3 border-b border-gray-100">
              <input lang="ja"
                value={productSearch}
                onChange={e => setProductSearch(e.target.value)}
                placeholder="商品名・コード・メーカー・カテゴリで検索（カナ/半角全角OK）"
                className="w-full px-3 py-2 border border-gray-200 rounded text-sm"
              />
            </div>
            <div className="flex-1 overflow-y-auto">
              {filteredProducts.length === 0 ? (
                <p className="p-6 text-center text-gray-400 text-sm">該当商品なし</p>
              ) : (
                filteredProducts.map(p => {
                  const clinicSpecificPrice = clinicId ? clinicPriceMap.get(clinicPriceKey(clinicId, p.id)) : undefined
                  const standardPrice = Number(p.price || 0)
                  const hasClinicPrice = clinicSpecificPrice !== undefined && clinicSpecificPrice !== standardPrice
                  return (
                  <button
                    key={p.id}
                    onClick={() => pickProduct(showProductPicker, p)}
                    className="w-full text-left px-3 py-3 sm:py-2 hover:bg-blue-50 border-b border-gray-100"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-bold text-gray-900">{p.name}<ManagedBadge location={p.location} /></p>
                        <p className="text-xs text-gray-500">
                          {p.product_code && <span className="mr-2">#{p.product_code}</span>}
                          {p.manufacturer && <span className="mr-2">{p.manufacturer}</span>}
                          {p.category && <span>{p.category}</span>}
                        </p>
                      </div>
                      <div className="text-right">
                        {hasClinicPrice ? (
                          <>
                            <p className="text-sm font-bold text-emerald-700 tabular-nums">
                              💡 ¥{clinicSpecificPrice!.toLocaleString()}
                              <span className="ml-1 font-normal text-emerald-600" style={{ fontSize: 11 }}>医院別</span>
                            </p>
                            <p style={{ fontSize: 11 }} className="text-gray-400 line-through tabular-nums">標準 ¥{standardPrice.toLocaleString()}</p>
                          </>
                        ) : (
                          <p className="text-sm font-bold text-gray-900 tabular-nums">¥{standardPrice.toLocaleString()}</p>
                        )}
                        <p className={"text-xs " + ((p.stock || 0) > 0 ? "text-gray-500" : "text-red-500")}>
                          {p.stock_managed === false ? "在庫管理なし" : `在庫 ${p.stock || 0}`}
                        </p>
                      </div>
                    </div>
                  </button>
                  )
                })
              )}
            </div>
            <div className="p-2 border-t border-gray-100 text-right">
              <button onClick={() => setShowProductPicker(null)} className="text-xs text-gray-500 underline">閉じる</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
