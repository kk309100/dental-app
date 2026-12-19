"use client"

import { useEffect, useMemo, useState } from "react"
import { usePathname } from "next/navigation"
import { remainingNeed, allocateStockToWaitingOrders } from "@/lib/order-stock"
import SupplierSearchSelect from "../_components/SupplierSearchSelect"
import { shipOrders } from "@/lib/shipment"
import { supabase, fetchAll, fetchAllData, fetchInChunks } from "@/lib/supabase"
import { fmtYen, ymd, parseDbDate } from "@/lib/invoice"

type Product = {
  id: string
  name: string
  product_code: string | null
  manufacturer: string | null
  stock: number | null
  cost: number | null
  price?: number | null
  barcode: string | null
}
type Supplier = { id: string; name: string; maker_name: string | null }

type Row = {
  productName: string         // 商品名（PDF由来 or 手入力）
  supplierJan: string         // PDF由来
  supplierCode: string        // PDF由来
  packSize: string            // 「20枚入」等
  quantity: string            // 数量（在庫加算数 = この数だけ stock 増える）
  unitPrice: string           // 単価（1個あたり）
  listPrice: string           // 定価（1個あたり。入れた行だけ、商品マスタの定価を更新する）
  memo: string
  manufacturer: string        // 新規作成時用
  productId: string           // 手動で選んだ商品マスタID（指定時はJAN/コード/名前の自動照合より優先）
  pdfName: string             // PDF/写真から読み取った元の商品名（参考表示用）
  pdfQty?: string             // 読み取った元の数量（「ばらす」などの換算を覚えるために残す）
  pdfPrice?: string           // 読み取った元の単価
  pdfListPrice?: string       // 読み取った元の定価
  packChecked?: boolean       // 覚えた換算を、すでに確かめた
  autoPack?: number           // 覚えた換算（×N）を、自動で当てた
  forceNew?: boolean          // 似た商品があっても、新規商品として登録すると、確認した
  matchOk?: boolean           // 品番・JANで商品に一致したが、商品名が大きく違うことを、確認して、その商品でよいとした
}

const newRow = (): Row => ({
  productName: "", supplierJan: "", supplierCode: "",
  packSize: "", quantity: "", unitPrice: "", listPrice: "",
  memo: "", manufacturer: "", productId: "", pdfName: "",
})

const INITIAL_ROWS = 10

export default function ReceivingPage() {
  const fromPath = usePathname()
  const [products, setProducts] = useState<Product[]>([])
  // JANコードの照合: 数字だけにして、先頭の0は無視する（13桁と、先頭に0が付いた14桁を、同じJANとして扱う）
  const normJan = (v: string | null | undefined) => String(v || "").normalize("NFKC").replace(/\D/g, "").replace(/^0+/, "")
  // 商品の barcode に無いJANは、DataLandのマスター（JAN付き）を経由して探す: JAN → マスター → マスターに紐づく商品
  const [janViaMaster, setJanViaMaster] = useState<Map<string, string>>(new Map())   // 正規化したJAN → 商品ID
  const janIndex = useMemo(() => {
    const m = new Map<string, Product>()
    for (const p of products) { const k = normJan(p.barcode); if (k.length >= 8 && !m.has(k)) m.set(k, p) }
    return m
  }, [products])
  async function resolveJansViaMaster(jans: string[]) {
    const wanted = Array.from(new Set(jans.map(normJan).filter(k => k.length >= 8 && !janIndex.has(k))))
    if (wanted.length === 0) return
    // マスター側のJANは、先頭に0が付いた形で入っていることがあるので、0を付けた形も一緒に探す
    const variants = wanted.flatMap(k => [k, "0" + k, "00" + k])
    const { data: ms } = await supabase.from("master_products").select("id,jan").in("jan", variants)
    if (!ms || ms.length === 0) return
    const masterJan = new Map(ms.map(m => [m.id as string, normJan(m.jan as string)]))
    const { data: ps } = await fetchInChunks("products", "id,master_product_id", "master_product_id", Array.from(masterJan.keys()))
    const next = new Map(janViaMaster)
    for (const p of ps || []) { const jan = masterJan.get(p.master_product_id as string); if (jan && !next.has(jan)) next.set(jan, p.id as string) }
    if (next.size !== janViaMaster.size) setJanViaMaster(next)
  }
  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [recent, setRecent] = useState<any[]>([])
  const [loading, setLoading] = useState(true)

  const [supplierId, setSupplierId] = useState("")
  // 覚えた記録: この仕入先の、納品書の表記（コード・商品名）→ 商品。仕入登録を確定するたびに、増える・育つ
  const [aliasMap, setAliasMap] = useState<Map<string, { productId: string; times: number; packFactor?: number }>>(new Map())
  useEffect(() => {
    if (!supplierId) { setAliasMap(new Map()); return }
    let alive = true
    ;(async () => {
      try {
        // pack_factor の列がまだ無いときは、その列なしで読む
        let res = await fetchAllData("supplier_product_aliases", "alias_key,product_id,times,pack_factor", (q: any) => q.eq("supplier_id", supplierId))
        if (res.error) res = await fetchAllData("supplier_product_aliases", "alias_key,product_id,times", (q: any) => q.eq("supplier_id", supplierId)) as typeof res
        if (res.error || !alive) return
        setAliasMap(new Map((res.data || []).map((a: { alias_key: string; product_id: string; times: number; pack_factor?: number | null }) => [a.alias_key, { productId: a.product_id, times: Number(a.times || 1), packFactor: a.pack_factor && Number(a.pack_factor) > 1 ? Number(a.pack_factor) : undefined }])))
      } catch { /* 表がまだ無いときは、記録なしで動く */ }
    })()
    return () => { alive = false }
  }, [supplierId])
  const [date, setDate] = useState(ymd(new Date()))
  const [updateCost, setUpdateCost] = useState(true)

  const [rows, setRows] = useState<Row[]>(Array.from({ length: INITIAL_ROWS }, newRow))

  const [pdfFile, setPdfFile] = useState<File | null>(null)
  const [parsing, setParsing] = useState(false)
  const [parseError, setParseError] = useState("")
  const [parseProgress, setParseProgress] = useState("")
  const [slipQueue, setSlipQueue] = useState<any[]>([])
  const [slipIdx, setSlipIdx] = useState(0)
  const [parsedMeta, setParsedMeta] = useState<{ supplier_name?: string; invoice_number?: string; invoice_date?: string; total?: number; itemCount?: number; rawJson?: string } | null>(null)

  const [pickerRow, setPickerRow] = useState<number | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [progress, setProgress] = useState({ done: 0, total: 0 })
  const [logs, setLogs] = useState<string[]>([])
  const [deliveredOrderIds, setDeliveredOrderIds] = useState<Set<string>>(new Set())
  const [creatingDelivery, setCreatingDelivery] = useState(false)
  // 仕入登録後の「これで出荷可能になった注文」結果
  const [postReceiveResult, setPostReceiveResult] = useState<null | {
    receivedRows: number
    totalAmount: number
    nowShippable: { orderId: string; clinicId: string; clinicName: string; deliveryNumber: string; itemCount: number; totalPrice: number }[]
    partiallyImpacted: number  // 入庫商品を含むがまだ出荷不可な注文数
    byClinic: { clinicId: string; clinicName: string; ready: number; waiting: number }[]  // 医院ごとの、納品できる注文・まだ待っている注文
    unregistered: { productId: string; name: string; qty: number }[]  // 待っている医院注文が無い入荷（紙注文などの入力漏れ候補）
  }>(null)

  useEffect(() => { fetchData() }, [])
  // 納品の画面から戻ってきたとき、登録後の「医院ごとの納品」の枠を、元に戻す
  const [deliveredClinics, setDeliveredClinics] = useState<string[]>([])
  useEffect(() => {
    try {
      if (new URLSearchParams(window.location.search).get("restore") === "1") {
        const saved = sessionStorage.getItem("denthub:postReceive")
        if (saved) setPostReceiveResult(JSON.parse(saved))
      }
      setDeliveredClinics(JSON.parse(sessionStorage.getItem("denthub:deliveredClinics") || "[]"))
    } catch { /* 戻せなくても、仕入れ登録そのものには影響しない */ }
  }, [])

  async function fetchData(opts?: { silent?: boolean }) {
    if (!opts?.silent) setLoading(true)
    // products は1万件超あるため、Supabase既定の1000件上限を回避するため fetchAll でページング取得する
    const [p, s, r] = await Promise.all([
      fetchAll("products", "id,name,product_code,manufacturer,stock,cost,price,barcode"),
      supabase.from("suppliers").select("id,name,maker_name").order("name").limit(50000),
      supabase.from("stock_receipts").select("*").order("created_at", { ascending: false }).limit(20),
    ])
    setProducts((p as Product[]) || [])
    setSuppliers((s.data as Supplier[]) || [])
    setRecent(r.data || [])
    if (!opts?.silent) setLoading(false)
  }

  function updateRow(i: number, partial: Partial<Row>) {
    setRows((prev) => prev.map((r, idx) => idx === i ? { ...r, ...partial } : r))
  }
  function addRow() { setRows((prev) => [...prev, newRow()]) }
  function removeRow(i: number) {
    setRows((prev) => {
      const next = prev.filter((_, idx) => idx !== i)
      return next.length === 0 ? [newRow()] : next
    })
  }
  function clearAll() {
    if (!confirm("入力をすべてクリアしますか？")) return
    setRows(Array.from({ length: INITIAL_ROWS }, newRow))
    setLogs([])
    setParsedMeta(null)
    setPdfFile(null)
    setSlipQueue([])
    setParseError("")
    setPostReceiveResult(null)
  }

  // 読み取った1枚の伝票を、入力表に反映する
  function applySlip(data: any, partial: boolean, pageWarn: string) {
    // items 配列を正規化（Claudeがフィールド名をずらして返す場合に対応）
    const rawItems: any[] = Array.isArray(data.items) ? data.items
      : Array.isArray(data.line_items) ? data.line_items
      : Array.isArray(data.products) ? data.products
      : []

    const newRows: Row[] = rawItems.map((it: any) => ({
      productName: it.supplier_product_name || it.product_name || it.name || it.商品名 || "",
      supplierJan: it.supplier_jan || it.jan || it.jan_code || it.barcode || "",
      supplierCode: it.supplier_product_code || it.product_code || it.code || it.品番 || "",
      packSize: it.pack_size || it.quantity_per_pack || it.入数 || "",
      quantity: String(it.quantity ?? it.qty ?? it.数量 ?? ""),
      unitPrice: String(it.unit_price ?? it.price ?? it.単価 ?? ""),
      listPrice: String(it.list_price ?? it.定価 ?? it.上代 ?? ""),
      memo: "",
      manufacturer: it.manufacturer || it.maker || it.メーカー || "",
      productId: "",
      pdfName: it.supplier_product_name || it.product_name || it.name || it.商品名 || "",
      pdfQty: String(it.quantity ?? it.qty ?? it.数量 ?? ""),
      pdfPrice: String(it.unit_price ?? it.price ?? it.単価 ?? ""),
      pdfListPrice: String(it.list_price ?? it.定価 ?? it.上代 ?? ""),
    })).filter(r => r.productName)  // 商品名が空の行は除去（読み取り元の数量・単価は、pdfQty・pdfPrice に残す）  // 商品名が空の行は除去

    // 常にrawJsonを保持（デバッグ用）
    const rawJsonStr = JSON.stringify(data, null, 2)
    setParsedMeta({
      supplier_name: data.supplier_name,
      invoice_number: data.invoice_number,
      invoice_date: data.invoice_date,
      total: data.total,
      itemCount: newRows.length,
      rawJson: rawJsonStr,
    })

    if (data.invoice_date) setDate(data.invoice_date)
    if (!supplierId && data.supplier_name) {
      const matched = suppliers.find((s) =>
        data.supplier_name.includes(s.name) || s.name.includes(data.supplier_name.split(/\s+/)[0])
      )
      if (matched) setSupplierId(matched.id)
    }

    const padded = newRows.length >= INITIAL_ROWS
      ? newRows
      : [...newRows, ...Array.from({ length: INITIAL_ROWS - newRows.length }, newRow)]
    setRows(padded)
    void resolveJansViaMaster(newRows.map(r => r.supplierJan).filter(Boolean))
    if (pageWarn) setParseError(pageWarn)
    else if (partial) setParseError(`⚠ 書類が長いため、途中までの ${newRows.length} 件しか読み取れていません。残りの明細は、ファイルを分けて（ページごとに）取り込み直すか、手で追加してください。`)
    setTimeout(() => document.getElementById("receiving-table")?.scrollIntoView({ behavior: "smooth", block: "start" }), 200)
  }

  async function uploadAndParse(file?: File) {
    const target = file || pdfFile
    if (!target) { setParseError("ファイルを選択してください"); return }
    if (file) setPdfFile(file)
    setParsing(true)
    setParseError("")
    setParsedMeta(null)
    try {
      const isPdf = target.type === "application/pdf" || target.name.toLowerCase().endsWith(".pdf")

      const isSheet = /.(xlsx|xls|csv)$/i.test(target.name)
      if (isSheet) {
        // Excel / CSV の納品明細: AIは使わず、列名で読み取り、納品書No.ごとに1伝票へまとめる
        const XLSX = await import("xlsx")
        const wb = XLSX.read(await target.arrayBuffer(), { type: "array", cellDates: false })
        const grid: any[][] = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: "" })
        const hi = grid.findIndex(r => r.some(c => String(c).includes("商品名")))
        if (hi < 0) throw new Error("「商品名」の列が見つかりません。1行目に列名（納品日・納品書No.・品番・商品名・数量・単価・金額）がある表にしてください")
        const head = grid[hi].map(c => String(c).trim())
        const col = (...names: string[]) => head.findIndex(h => names.some(n => h.includes(n)))
        const cDate = col("納品日", "伝票日付", "日付"), cNo = col("納品書No", "伝票№", "伝票No", "伝票番号"), cMemo = col("摘要")
        const cJan = col("JAN", "ＪＡＮ", "バーコード", "ﾊﾞｰｺｰﾄﾞ"), cCode = col("品番", "商品コード", "コード"), cName = col("商品名"), cQty = col("数量"), cUnit = col("単価"), cList = col("定価", "上代", "希望小売"), cAmt = col("金額")
        const num = (v: any) => { const x = Number(String(v ?? "").replace(/[¥,\s]/g, "")); return Number.isFinite(x) ? x : 0 }
        const dateOf = (v: any) => { const m = String(v || "").match(/(\d{4})[\/.-](\d{1,2})[\/.-](\d{1,2})/); return m ? `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}` : "" }
        const groups = new Map<string, any>()
        for (const r of grid.slice(hi + 1)) {
          const name = String(r[cName] ?? "").trim()
          if (!name) continue
          const no = cNo >= 0 ? String(r[cNo] ?? "").trim() : ""
          const date = cDate >= 0 ? dateOf(r[cDate]) : ""
          const key = no + "|" + date
          if (!groups.has(key)) groups.set(key, { invoice_number: no, invoice_date: date, memo: cMemo >= 0 ? String(r[cMemo] ?? "") : "", items: [] as any[] })
          const qty = num(r[cQty]); const up = num(r[cUnit]); const amt = cAmt >= 0 ? num(r[cAmt]) : qty * up
          const unit = qty > 0 && amt > 0 && Math.abs(qty * up - amt) > 1 ? amt / qty : up   // 割引後の金額が正
          groups.get(key).items.push({ supplier_jan: cJan >= 0 ? String(r[cJan] ?? "").trim() : "", supplier_product_code: cCode >= 0 ? String(r[cCode] ?? "").trim() : "", supplier_product_name: name, quantity: qty, unit_price: unit, list_price: cList >= 0 ? (num(r[cList]) || null) : null, amount: amt })
        }
        const sheetSlips = Array.from(groups.values()).map(g => ({ ...g, total: g.items.reduce((t: number, i: any) => t + (i.amount || 0), 0) }))
        if (sheetSlips.length === 0) throw new Error("明細が見つかりませんでした")
        if (sheetSlips.length > 1) { setSlipQueue(sheetSlips); setSlipIdx(0) } else setSlipQueue([])
        applySlip(sheetSlips[0], false, "")
        return
      }
      const toB64 = (blob: Blob) => new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload  = () => resolve((reader.result as string).split(",")[1])
        reader.onerror = () => reject(new Error("ファイル読み込み失敗"))
        reader.readAsDataURL(blob)
      })
      const callParse = async (body: Record<string, any>) => {
        const r = await fetch("/api/parse-receiving", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
        const j = await r.json()
        if (!r.ok) throw new Error(j.detail ? `${j.error}

【詳細】${j.detail}` : (j.error || "解析失敗"))
        return j as { data: any; partial?: boolean }
      }

      let data: any
      let partial = false
      let pageWarn = ""
      let slips: any[] = []
      if (isPdf) {
        // 複数ページ（スキャンした納品書の束）は、1ページずつ分けて読み取り、明細を1つにまとめる
        const { PDFDocument } = await import("pdf-lib")
        const src = await PDFDocument.load(await target.arrayBuffer(), { ignoreEncryption: true })
        const n = src.getPageCount()
        if (n <= 1) {
          ;({ data, partial = false } = await callParse({ pdfBase64: await toB64(target) }))
        } else {
          const results: any[] = new Array(n)
          const failed: number[] = []
          let next = 0, done = 0
          let lastErr = ""
          setParseProgress(`0 / ${n} ページ`)
          await Promise.all(Array.from({ length: Math.min(3, n) }, async () => {
            while (next < n) {
              const i = next++
              try {
                const doc = await PDFDocument.create()
                ;(await doc.copyPages(src, [i])).forEach(p => doc.addPage(p))
                const b64 = await toB64(new Blob([await doc.save() as BlobPart], { type: "application/pdf" }))
                let res: { data: any; partial?: boolean } | null = null
                for (let t = 0; t < 3 && !res; t++) {
                  try { res = await callParse({ pdfBase64: b64 }) } catch (e) {
                    lastErr = (e as Error).message
                    // キーが無効・未設定のときは、何度やっても同じなので、すぐやめる
                    if (/401|authentication|invalid x-api-key|API_KEY/.test(lastErr)) break
                    await new Promise(r => setTimeout(r, 1500 * (t + 1)))
                  }
                }
                if (res) { results[i] = res; if (res.partial) partial = true } else failed.push(i + 1)
              } catch { failed.push(i + 1) }
              done++
              setParseProgress(`${done} / ${n} ページ`)
            }
          }))
          const ok = results.filter(Boolean)
          if (ok.length === 0) throw new Error("どのページも読み取れませんでした" + (lastErr ? `\n\n【原因】${lastErr}` : ""))
          // 伝票ごと（ページごと）に分ける。日付・伝票番号が違うので、1枚ずつ確認して入荷確定する
          slips = ok.map(r => r.data)
          data = slips[0]
          if (failed.length) { failed.sort((x, y) => x - y); pageWarn = `⚠ 読み取れなかったページがあります（${failed.join(", ")} ページ目）。そのページだけ別に取り込み直してください。` }
        }
      } else {
        const res = await callParse({ imageBase64: await toB64(target), mediaType: target.type || "image/jpeg" })
        data = res.data; partial = !!res.partial
      }

      if (slips.length > 1) { setSlipQueue(slips); setSlipIdx(0); applySlip(slips[0], false, pageWarn) }
      else applySlip(data, partial, pageWarn)
    } catch (e) {
      setParseError((e as Error).message)
    } finally {
      setParsing(false)
      setParseProgress("")
    }
  }

  // 商品マスタ検索: JAN → product_code → name
  // PDF由来のコード・商品名は全角/半角・大小文字・前後の空白が揺れやすいため正規化して比較する
  function normKey(s: string | null | undefined): string {
    return String(s || "").normalize("NFKC").toLowerCase().trim().replace(/\s+/g, "")
  }
  // 覚えた記録の、組み立て（品番があれば品番、商品名があれば商品名。どちらも、正規化して、記録する）
  function aliasKeysOf(row: Row): string[] {
    const keys: string[] = []
    if (row.supplierCode && normKey(row.supplierCode).length >= 3) keys.push("code:" + normKey(row.supplierCode))
    if (row.productName && normKey(row.productName).length >= 3) keys.push("name:" + normKey(row.productName))
    return keys
  }
  // 品番・JANだけで商品に一致し、伝票の商品名と、商品マスタの名前が、大きく違うとき（品番が、別の商品と、同じ番号だった、など）
  // 手で選んだ行・覚えた記録で一致した行は、確認済みなので、対象外。名前が、2文字ずつの重なりで、5割に満たないときだけ、確認を求める（同じ商品の表記違いは、0.7〜0.95ほど。今回の事例は、0.37）
  function codeMatchSuspicious(row: Row, p: Product | undefined): boolean {
    if (!p || row.matchOk || row.productId || learnedProduct(row)) return false
    if (!row.supplierCode && !row.supplierJan) return false
    const a = normKey(row.productName), b = normKey(p.name)
    if (a.length < 4 || b.length < 4 || a === b) return false
    const grams = (x: string) => { const m = new Map<string, number>(); for (let i = 0; i < x.length - 1; i++) { const g = x.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1) } return m }
    const ga = grams(a), gb = grams(b)
    let common = 0
    for (const [g, n] of ga) common += Math.min(n, gb.get(g) || 0)
    const dice = (2 * common) / ((a.length - 1) + (b.length - 1))
    return dice < 0.5
  }
  function learnedProduct(row: Row): Product | undefined {
    if (aliasMap.size === 0) return undefined
    for (const k of aliasKeysOf(row)) {
      const a = aliasMap.get(k)
      if (a) { const p = products.find(x => x.id === a.productId); if (p) return p }
    }
    return undefined
  }
  // 仕入登録を確定した行の、組を覚える。すでにあれば、回数を足す。商品が違っていたら、今回の商品に、書き換える（新しい選択を優先）
  // 換算（ばらす）: 読み取った数量の、整数倍（2倍以上）で登録したら、その倍率を覚える。読み取った数量のまま登録したら、覚えた倍率を消す
  function packFactorOf(row: Row): number | null | undefined {
    const q0 = Number(row.pdfQty), qf = Number(row.quantity)
    if (!row.pdfQty || !(q0 > 0) || !(qf > 0)) return undefined      // 読み取った数量が無い行（手入力）は、触らない
    if (qf === q0) return null                                         // 換算なし
    const r = qf / q0
    return Number.isInteger(r) && r >= 2 ? r : undefined               // 整数倍でないものは、換算として覚えない
  }
  async function learnAlias(row: Row, productId: string) {
    if (!supplierId) return
    try {
      const pf = packFactorOf(row)
      for (const k of aliasKeysOf(row)) {
        const cur = aliasMap.get(k)
        const withPack = pf === undefined ? {} : { pack_factor: pf }
        const nextPack = pf === undefined ? cur?.packFactor : (pf === null ? undefined : pf)
        const write = async (op: "update" | "insert", body: Record<string, unknown>) => {
          let r = op === "update"
            ? await supabase.from("supplier_product_aliases").update({ ...body, ...withPack }).eq("supplier_id", supplierId).eq("alias_key", k)
            : await supabase.from("supplier_product_aliases").insert({ ...body, ...withPack, supplier_id: supplierId, alias_key: k })
          // pack_factor の列がまだ無いときは、その列なしで書く
          if (r.error && pf !== undefined) r = op === "update"
            ? await supabase.from("supplier_product_aliases").update(body).eq("supplier_id", supplierId).eq("alias_key", k)
            : await supabase.from("supplier_product_aliases").insert({ ...body, supplier_id: supplierId, alias_key: k })
          return r
        }
        if (cur && cur.productId === productId) {
          await write("update", { times: cur.times + 1, last_used_at: new Date().toISOString() })
          aliasMap.set(k, { productId, times: cur.times + 1, packFactor: nextPack })
        } else if (cur) {
          await write("update", { product_id: productId, times: 1, last_used_at: new Date().toISOString() })
          aliasMap.set(k, { productId, times: 1, packFactor: nextPack })
        } else {
          const r = await write("insert", { product_id: productId })
          if (!r.error) aliasMap.set(k, { productId, times: 1, packFactor: nextPack })
        }
      }
      setAliasMap(new Map(aliasMap))
    } catch { /* 表がまだ無い・書けないときは、覚えずに続ける（仕入登録には、影響しない） */ }
  }
  useEffect(() => {
    if (aliasMap.size === 0) return
    let changed = false
    const next = rows.map(r => {
      if (r.packChecked || !r.pdfQty) return r
      const hit = aliasKeysOf(r).map(k => aliasMap.get(k)).find(a => a && a.packFactor && a.packFactor > 1)
      if (!hit || !hit.packFactor) return r
      const q0 = Number(r.pdfQty), p0 = Number(r.pdfPrice)
      if (!(q0 > 0) || Number(r.quantity) !== q0) return { ...r, packChecked: true }   // 人がすでに直した行は、触らない
      changed = true
      return { ...r, packChecked: true, autoPack: hit.packFactor, quantity: String(q0 * hit.packFactor), unitPrice: Number.isFinite(p0) && r.pdfPrice !== "" ? String(Math.round((p0 / hit.packFactor) * 100) / 100) : r.unitPrice, listPrice: Number(r.pdfListPrice) > 0 ? String(Math.round((Number(r.pdfListPrice) / hit.packFactor) * 100) / 100) : r.listPrice }
    })
    if (changed) setRows(next)
  }, [aliasMap, rows])   // eslint-disable-line react-hooks/exhaustive-deps

  function findProduct(row: Row): Product | undefined {
    if (row.productId) {
      const picked = products.find((p) => p.id === row.productId)
      if (picked) return picked
    }
    const learned = learnedProduct(row)
    if (learned) return learned
    if (row.supplierJan) {
      const key = normJan(row.supplierJan)
      if (key.length >= 8) {
        const m = janIndex.get(key)
        if (m) return m
        const pid = janViaMaster.get(key)
        const viaMaster = pid ? products.find((p) => p.id === pid) : undefined
        if (viaMaster) return viaMaster
      }
    }
    if (row.supplierCode) {
      const key = normKey(row.supplierCode)
      const m = products.find((p) => normKey(p.product_code) === key)
      if (m) return m
    }
    if (row.supplierCode) {
      // 仕入先の品番を、自社の商品名の先頭に付けて登録している商品（例: 「A957-22-1610H ｴﾝﾊﾟﾜｰ2…」）に一致させる。
      // 品番の直後が英数字・ハイフンなら別の品番の一部なので除く。1件に決まるときだけ採用。
      // ハイフンの有無（A1475-18-1112 と A1475181112）は同じ品番として扱う
      const dehyphen = (s: string) => s.replace(/[-‐‑–—―]/g, "")
      const key = dehyphen(normKey(row.supplierCode))
      if (key.length >= 4) {
        const hits = products.filter((p) => {
          const n = dehyphen(normKey(p.name))
          return n.startsWith(key) && !/[a-z0-9]/.test(n.charAt(key.length))
        })
        if (hits.length === 1) return hits[0]
      }
    }
    if (row.productName) {
      const key = normKey(row.productName)
      return products.find((p) => normKey(p.name) === key)
    }
    return undefined
  }

  // 完全一致する商品が無い場合、名前が部分一致する候補を提示する。
  // 紙注文などで手入力した商品名が商品マスタと1文字でも違うと気づかず新規商品として
  // 重複登録されてしまい在庫が2つのレコードに分かれてズレる事故を防ぐため。
  function findSimilarProducts(row: Row): Product[] {
    if (!row.productName.trim()) return []
    const key = normKey(row.productName)
    if (key.length < 2) return []
    return products
      .filter((p) => {
        const pKey = normKey(p.name)
        return pKey !== key && (pKey.includes(key) || key.includes(pKey))
      })
      .slice(0, 5)
  }

  // 数量がマイナスの行は返品（在庫が減る）。0・数字でない行は除く
  const validRows = rows.filter((r) => r.productName.trim() && Number.isFinite(Number(r.quantity)) && Number(r.quantity) !== 0)
  const totalAmount = validRows.reduce((s, r) => s + (Number(r.unitPrice) || 0) * Number(r.quantity), 0)

  const [teaching, setTeaching] = useState(false)
  async function teachOnly() {
    if (!supplierId) { alert("先に、仕入先を選んでください"); return }
    const matched = validRows.map(r => ({ row: r, product: findProduct(r) })).filter(x => x.product)
    const skipped = validRows.length - matched.length
    if (matched.length === 0) { alert("商品に一致している行がありません。先に、商品を選んで(紐づけて)ください"); return }
    if (!confirm(`覚えさせるだけを行います。\n\n・覚える行: ${matched.length}行（納品書の表記 と 商品 の組）\n・商品に一致していない行: ${skipped}行（覚えません）\n\n在庫・仕入履歴・商品マスタは、一切、変わりません。\nこの仕入先の記録として、次回から、突き合わせに使います。よろしいですか？`)) return
    setTeaching(true)
    const before = aliasMap.size
    for (const x of matched) await learnAlias(x.row, x.product!.id)
    setTeaching(false)
    alert(`覚えました（${matched.length}行）。この仕入先で覚えた記録: ${before}件 → ${aliasMap.size}件`)
  }

  // 在庫を「今の在庫＋入荷数」に更新する。画面を開いた時点の在庫ではなく、書き込む直前の在庫を読み直し、
  // 読んだ在庫のままのときだけ書く（途中で他の画面が在庫を変えたら、読み直してやり直す）。書き込めなかったときは、エラーにする
  async function addStockSafely(productId: string, qty: number, extra: { cost?: number; price?: number }): Promise<{ before: number; after: number }> {
    for (let t = 0; t < 8; t++) {
      const { data: cur, error: re } = await supabase.from("products").select("stock").eq("id", productId).single()
      if (re) throw new Error("在庫の読み取りに失敗: " + re.message)
      const before = Number(cur?.stock || 0)
      const after = before + qty
      let q = supabase.from("products").update({ stock: after, ...extra }).eq("id", productId)
      q = cur?.stock == null ? q.is("stock", null) : q.eq("stock", cur.stock)
      const { data: upd, error: ue } = await q.select("id")
      if (ue) throw new Error("在庫の更新に失敗: " + ue.message)
      if (upd && upd.length > 0) return { before, after }
    }
    throw new Error("在庫を更新できませんでした（同時に別の画面が在庫を変えている、または書き込みが許可されていません）")
  }

  async function submitAll() {
    if (validRows.length === 0) { alert("有効な行がありません"); return }
    // 似た商品がある行は、「商品を選ぶ」か「新規として登録」を、必ず、選んでもらう（名前が1文字違うだけで、商品が二重にできるのを防ぐ）
    const undecided = validRows.filter((r) => !findProduct(r) && !r.forceNew && findSimilarProducts(r).length > 0)
    const mismatched = validRows.filter((r) => codeMatchSuspicious(r, findProduct(r)))
    if (mismatched.length > 0) {
      const NL2 = String.fromCharCode(10)
      alert(`品番（コード）で商品に一致しましたが、商品名が大きく違う行が、${mismatched.length}行あります。` + NL2 + "別の商品に、入荷されてしまう恐れがあります。各行で、「この商品でOK」を押すか、商品を選び直してください。" + NL2 + NL2 + mismatched.slice(0, 15).map((r) => "・" + r.productName + "  →  " + (findProduct(r)?.name || "")).join(NL2))
      return
    }
    if (undecided.length > 0) {
      const NL = String.fromCharCode(10)
      alert(`似た商品がある行が、${undecided.length}行あります。` + NL + "登録の前に、各行で「商品を選ぶ」か「新規として登録」を、選んでください。" + NL + NL + undecided.slice(0, 15).map((r) => "・" + r.productName).join(NL))
      return
    }
    // 商品名が空・数量が0や空の行は、登録されずに黙って除かれていた（PDFの読み取り漏れが、気づかれない）。除かれる行を、はっきり知らせる
    const droppedRows = rows.filter((r) => !validRows.includes(r) && (r.productName.trim() || r.pdfName.trim() || r.supplierCode.trim() || String(r.quantity).trim() !== ""))
    if (droppedRows.length > 0) {
      const NLd = String.fromCharCode(10)
      const list = droppedRows.slice(0, 10).map((r) => "・" + (r.productName.trim() || r.pdfName.trim() || r.supplierCode.trim() || "(商品名なし)") + "（数量: " + (String(r.quantity).trim() || "空") + "）").join(NLd)
      if (!confirm(`次の ${droppedRows.length}行は、商品名が空か、数量が0・空のため、登録されません。` + NLd + NLd + list + (droppedRows.length > 10 ? NLd + "…ほか" + (droppedRows.length - 10) + "行" : "") + NLd + NLd + "このまま、ほかの行だけ登録しますか？（キャンセルで、戻って直せます）")) return
    }
    const newProductNames = validRows.filter((r) => !findProduct(r)).map((r) => r.productName)
    const newProductWarning = newProductNames.length > 0
      ? `\n\n⚠ 以下は商品マスタに一致が無いため新規商品として登録されます（既存商品の表記ゆれの可能性があれば一旦キャンセルしてご確認ください）:\n${newProductNames.map((n) => "・" + n).join("\n")}`
      : ""
    if (!confirm(`${validRows.length}行を仕入登録します。\n合計仕入額: ${fmtYen(totalAmount)}${newProductWarning}\n\nよろしいですか？`)) return

    setSubmitting(true)
    setPostReceiveResult(null)  // 前回の結果をクリア
    setLogs([])
    setProgress({ done: 0, total: validRows.length })
    if (!supplierId && !confirm("仕入先が選ばれていません。\nこのまま登録すると、仕入れ番号が付かず、「仕入れをまとめて直す」に出ません。\n\nこのまま登録しますか？（「キャンセル」で、仕入先を選び直せます）")) return
    const backdated = !!date && date !== ymd(new Date())
    const receivedAt = `${date}T12:00:00`
    const newLogs: string[] = []
    const stockedProductIds: string[] = []  // 入庫した商品IDをループ内で蓄積
    const succeededRows: Row[] = []   // 登録できた行（一部だけ失敗したとき、登録できた行は表から外し、失敗した行だけ残す）
    let failedCount = 0
    const receivedLines: { productId: string; name: string; qty: number }[] = []

    // 新しく作る商品で、仕入先の品番がないものには、自社コード（9999＋6桁の連番）を付ける
    let ownCodeNext: number | null = null
    const nextOwnCode = async (): Promise<string> => {
      if (ownCodeNext === null) {
        const { data } = await supabase.from("products").select("product_code").like("product_code", "9999%").lt("product_code", "9999900000").order("product_code", { ascending: false }).limit(50)
        let max = 0
        for (const p of data || []) { const m = String(p.product_code || "").match(/^9999([0-9]{6})$/); if (m) max = Math.max(max, Number(m[1])) }
        ownCodeNext = max + 1
      }
      return "9999" + String(ownCodeNext++).padStart(6, "0")
    }
    // 今回の登録ぶんを1つにまとめる記録（番号 No. が付く）。後で、仕入先や日付をまとめて直せる
    let invoiceId: string | null = null
    try {
      const { data, error: he } = await supabase.from("supplier_invoices").insert({
        supplier_id: supplierId || null,
        invoice_date: date,
        invoice_number: parsedMeta?.invoice_number || null,
        total_amount: totalAmount,
        pdf_filename: pdfFile?.name || null,
        pdf_data: parsedMeta || null,
        notes: parsedMeta ? null : "手入力",
        status: "確定",
        confirmed_at: new Date().toISOString(),
      }).select("id,receipt_no").single()
      invoiceId = data?.id || null
      if (he && supplierId) alert("仕入れ番号を作れませんでした（入荷の登録は続けます）: " + he.message)
      if (data?.receipt_no) { newLogs.push(`✓ 仕入れ番号 No.${data.receipt_no}（間違いは「仕入れをまとめて直す」で直せます）`); setLogs([...newLogs]) }
    } catch { /* 失敗しても入荷の登録は続ける */ }

    // 「発注書なしで届いた商品」を後から一覧で振り返れるようにするため、
    // 未入荷・部分入荷の発注書に載っている商品IDを事前に集計しておく。
    // ここに無い商品を受け取った場合、紙注文などでデンハブに未入力の
    // 発注だった可能性が高いとみなし、メモにタグを付ける。
    const productIdsWithOpenPO = new Set<string>()
    try {
      // 1000件の上限に切られないよう、ページングで全件取得する（発注書の明細は1000行を超える）
      const openPos = await fetchAll("purchase_orders", "id", (q: any) => q.in("status", ["発注済", "発注済み", "部分入荷"]).order("id"))
      const openPoIds = (openPos || []).map((po: any) => po.id)
      for (let i = 0; i < openPoIds.length; i += 100) {
        const openItems = await fetchAll("purchase_order_items", "id,product_id,purchase_order_id", (q: any) => q.in("purchase_order_id", openPoIds.slice(i, i + 100)).order("id"))
        for (const it of openItems || []) {
          if (it.product_id) productIdsWithOpenPO.add(it.product_id)
        }
      }
    } catch { /* 取得失敗時はタグ付けをスキップして通常通り進める */ }

    for (let i = 0; i < validRows.length; i++) {
      const row = validRows[i]
      try {
        const qty = Number(row.quantity)
        const price = row.unitPrice === "" ? null : Number(row.unitPrice)
        const listPrice = Number(row.listPrice) > 0 ? Number(row.listPrice) : null   // 空欄・0 は、マスタの定価を変えない

        // 商品検索 or 新規作成
        let product = findProduct(row)
        if (!product && qty < 0) throw new Error("返品（マイナス）は、商品マスタにある商品だけです。先に商品を紐づけてください")
        if (!product) {
          // 新規作成
          const supplierName = suppliers.find((s) => s.id === supplierId)?.name || ""
          const { data: newP, error: cpe } = await supabase.from("products").insert({
            name: row.productName.trim(),
            product_code: row.supplierCode || await nextOwnCode(),
            manufacturer: row.manufacturer || supplierName || null,
            barcode: row.supplierJan || null,
            stock: 0,
            reorder_level: 10,
            cost: price,
            price: listPrice ?? 0,
            is_active: true,
          }).select().single()
          if (cpe) throw new Error("商品新規作成失敗: " + cpe.message)
          product = newP as Product
          newLogs.push(`+ 新規商品作成: ${product.name}`)
          setProducts((prev) => [...prev, product!])
        }

        // この仕入先の、この表記は、この商品、と覚える（次回から、突き合わせの最優先で使う）
        await learnAlias(row, product.id)

        // 在庫 + cost 更新（数量 = 在庫加算）
        const productUpdate: { cost?: number; price?: number } = {}
        if (listPrice !== null && Number(product.price || 0) !== listPrice) productUpdate.price = listPrice
        if (price !== null && updateCost && qty > 0) productUpdate.cost = price   // 返品では原価を更新しない
        const { before, after } = await addStockSafely(product.id, qty, productUpdate)

        const noOpenPO = qty > 0 && !productIdsWithOpenPO.has(product.id)
        const memoStr = [
          qty < 0 ? "返品" : "",
          row.memo,
          parsedMeta?.invoice_number ? `伝票:${parsedMeta.invoice_number}` : "",
          noOpenPO ? "⚠発注記録なし" : "",
        ].filter(Boolean).join(" / ")
        const { error: re } = await supabase.from("stock_receipts").insert({
          product_id: product.id,
          quantity: qty,
          memo: memoStr || null,
          supplier_id: supplierId || null,
          ...(invoiceId ? { supplier_invoice_id: invoiceId } : {}),
          unit_price: price,
          ...(backdated ? { created_at: receivedAt } : {}),   // 過去の日付で入荷登録したときは、その日付を入荷日にする
        })
        if (re) {
          // 入荷の記録が残せなかったときは、増やした在庫を元に戻す（在庫だけ増えて記録がない、を防ぐ）
          try { await addStockSafely(product.id, -qty, {}) } catch { /* 戻せなかったときは、下のエラーで知らせる */ }
          throw new Error("入荷の記録を残せなかったため、この行は登録していません: " + re.message)
        }

        // stock_movements にも記録（失敗しても、入荷そのものは成立しているので、警告として残す）
        try {
          const { error: mvErr } = await supabase.from("stock_movements").insert({
            product_id: product.id,
            movement_type: qty < 0 ? "仕入返品" : "入庫",
            quantity: qty,
            before_stock: before,
            after_stock: after,
            ref_type: "stock_receipt",
            reason: (qty < 0 ? "返品 " : "") + (parsedMeta?.invoice_number ? `仕入伝票 ${parsedMeta.invoice_number}` : "仕入入力"),
            ...(backdated ? { occurred_at: receivedAt } : {}),
          })
          if (mvErr) newLogs.push(`⚠ ${product.name}: 在庫の動きの記録だけ残せませんでした（在庫は増えています）: ${mvErr.message}`)
        } catch { /* スキップ */ }

        succeededRows.push(row)
        newLogs.push(`✓ ${product.name} ${qty > 0 ? "+" : ""}${qty}${qty < 0 ? "（返品）" : ""}${productUpdate.price !== undefined ? `（定価 ${fmtYen(Number(product.price || 0))} → ${fmtYen(productUpdate.price)}）` : ""}`)
        if (qty > 0) {   // 返品は、出荷可能な注文の判定には使わない
          stockedProductIds.push(product.id)  // 後の「出荷可能注文」判定で使用
          receivedLines.push({ productId: product.id, name: product.name, qty })
        }
      } catch (e) {
        failedCount++
        newLogs.push(`✗ ${row.productName}: ${(e as Error).message}`)
      }
      setProgress({ done: i + 1, total: validRows.length })
      setLogs([...newLogs])
    }

    setSubmitting(false)
    if (failedCount === 0) {
      setRows(Array.from({ length: INITIAL_ROWS }, newRow))
      setParsedMeta(null)
      setPdfFile(null)
    } else {
      // 一部だけ失敗: 登録できた行は表から外す（残すと、もう一度押したときに、二重に入荷される）。失敗した行だけ残して、直して再登録できる
      setRows((prev) => {
        const left = prev.filter((r) => !succeededRows.includes(r))
        return left.length > 0 ? left : Array.from({ length: INITIAL_ROWS }, newRow)
      })
      const NLf = String.fromCharCode(10)
      alert(`⚠ 登録できなかった行が ${failedCount}行 あります（登録できた行: ${succeededRows.length}行）。` + NLf + NLf + newLogs.filter((l) => l.startsWith("✗")).slice(0, 10).join(NLf) + NLf + NLf + "登録できた行は、表から外しました。残っている行が、登録できなかった行です。直して、もう一度登録してください。")
    }
    // 入荷した商品を、待っている注文（準備中）へ、先に注文した順に確保する（箱のみ）。確保した分は、在庫から引いて、その注文の分として取り置く
    if (stockedProductIds.length > 0) {
      try {
        const al = await allocateStockToWaitingOrders(stockedProductIds, "入荷分を確保")
        for (const a of al.allocations) newLogs.push(`📦 ${a.clinicName}（${a.deliveryNumber}）に ${a.qty}個 確保: ${a.productName}${a.done ? "" : "（一部。残りは、次の入荷で）"}`)
        for (const e of al.errors) newLogs.push(`⚠ 確保できなかった分があります: ${e}`)
        if (al.allocations.length || al.errors.length) setLogs([...newLogs])
      } catch (e) { newLogs.push(`⚠ 注文への確保で問題がありました: ${(e as Error).message}`); setLogs([...newLogs]) }
    }
    fetchData({ silent: true })

    // 入庫した商品で「出荷可能になった注文」を全件出力
    // 1) この入庫商品を含む未納品注文を取得
    // 2) その注文の全 items について現在庫を確認
    // 3) 全 items の在庫が足りる注文だけ "出荷可能" として通知
    let nowShippableList: typeof postReceiveResult extends infer T ? (T extends { nowShippable: infer L } ? L : never) : never = [] as any
    let partiallyImpacted = 0
    const clinicSummary = new Map<string, { clinicId: string; clinicName: string; ready: number; waiting: number }>()
    const bumpClinic = (clinicId: string, clinicName: string, key: "ready" | "waiting") => {
      const c = clinicSummary.get(clinicId) || { clinicId, clinicName, ready: 0, waiting: 0 }
      c[key]++
      clinicSummary.set(clinicId, c)
    }
    const productIdsWithPendingOrder = new Set<string>()  // 未納品の医院注文が待っている商品ID
    let pendingLookupOk = false
    if (stockedProductIds.length > 0) {
      try {
        // 未納品注文（表記ゆれ「納品済」も除外。完了系を除いた active のみ）
        const { data: allOrders } = await fetchAllData("orders", "id,clinic_id,status,total_price,delivery_number")
        const pendingOrders = (allOrders || []).filter(
          (o: any) => !["納品済み", "納品済", "キャンセル", "取消"].includes(o.status)
        )
        const pendingOrderIds = pendingOrders.map((o: any) => o.id)

        if (pendingOrderIds.length === 0) pendingLookupOk = true
        if (pendingOrderIds.length > 0) {
          // 入庫商品を含む注文だけに絞り込み
          const { data: pendingItems } = await fetchInChunks("order_items", "order_id,product_id,quantity", "order_id", pendingOrderIds)
          const stocked = new Set(stockedProductIds)
          const hitItems = (pendingItems || []).filter((it: any) => stocked.has(it.product_id))
          ;(hitItems || []).forEach((it: any) => { if (it.product_id) productIdsWithPendingOrder.add(it.product_id) })
          pendingLookupOk = true
          const affectedOrderIds = Array.from(new Set((hitItems || []).map((it: any) => it.order_id)))

          if (affectedOrderIds.length > 0) {
            // 全 items を取得（影響注文の全行を見て出荷可否判定）
            const { data: allItemsForAffected } = await fetchInChunks("order_items", "id,order_id,product_id,quantity,stock_deducted", "order_id", affectedOrderIds)

            // 必要な全 product_id の現在庫を取得
            const allProductIds = Array.from(new Set((allItemsForAffected || []).map((it: any) => it.product_id).filter(Boolean)))
            const { data: prodStocks } = await fetchInChunks("products", "id,stock", "id", allProductIds)
            const stockMap = new Map<string, number>((prodStocks || []).map((p: any) => [p.id, Number(p.stock || 0)]))

            // 医院名取得
            const clinicIds = Array.from(new Set(pendingOrders.filter((o: any) => affectedOrderIds.includes(o.id)).map((o: any) => o.clinic_id)))
            const { data: cls } = await supabase.from("clinics").select("id,name").in("id", clinicIds)
            const clinicMap = new Map<string, string>((cls || []).map((c: any) => [c.id, c.name]))

            // 注文ごとに「全 items の在庫充足？」判定
            const itemsByOrder = new Map<string, any[]>()
            ;(allItemsForAffected || []).forEach((it: any) => {
              if (!itemsByOrder.has(it.order_id)) itemsByOrder.set(it.order_id, [])
              itemsByOrder.get(it.order_id)!.push(it)
            })

            const shippable: any[] = []
            let partial = 0
            for (const oid of affectedOrderIds) {
              const its = itemsByOrder.get(oid) || []
              const allOk = its.every(it => Number(stockMap.get(it.product_id) || 0) >= remainingNeed(it))   // 受注処理で、すでに在庫から引いた分は、除く
              const ord = pendingOrders.find((o: any) => o.id === oid)
              if (!ord) continue
              bumpClinic(ord.clinic_id, clinicMap.get(ord.clinic_id) || "(医院不明)", allOk ? "ready" : "waiting")
              if (allOk) {
                shippable.push({
                  orderId: oid,
                  clinicId: ord.clinic_id,
                  clinicName: clinicMap.get(ord.clinic_id) || "(医院不明)",
                  deliveryNumber: ord.delivery_number || oid.slice(0, 8),
                  itemCount: its.length,
                  totalPrice: Number(ord.total_price || 0),
                })
              } else {
                partial++
              }
            }
            nowShippableList = shippable
            partiallyImpacted = partial
          }
        }
      } catch { /* スキップ */ }
    }

    try { sessionStorage.removeItem("denthub:deliveredClinics") } catch { /* 無視 */ }
    setDeliveredClinics([])
    const postResult = {
      receivedRows: validRows.length,
      totalAmount,
      nowShippable: nowShippableList,
      partiallyImpacted,
      byClinic: Array.from(clinicSummary.values()).sort((a, b) => b.ready - a.ready || a.clinicName.localeCompare(b.clinicName, "ja")),
      // 照会に失敗した場合は誤案内を避けるため空にする
      unregistered: pendingLookupOk ? receivedLines.filter((l) => !productIdsWithPendingOrder.has(l.productId)) : [],
    }
    try { sessionStorage.setItem("denthub:postReceive", JSON.stringify(postResult)) } catch { /* 保存できなくても、画面には出る */ }
    setPostReceiveResult(postResult)
  }

  // 指定注文を「納品済み」に更新して納品書印刷ページを開く
  async function createDeliveryNote(orderIds: string[]) {
    if (orderIds.length === 0) return
    setCreatingDelivery(true)
    try {
      const r = await shipOrders(orderIds)   // 納品済みにして、在庫も引く
      if (r.errors.length) throw new Error(r.errors.join(" / "))
      setDeliveredOrderIds(prev => new Set([...prev, ...orderIds]))
      window.open(`/admin/deliveries/print?ids=${orderIds.join(",")}&merge=1`, "_blank")
    } catch (e) {
      alert("納品書作成に失敗しました: " + (e as Error).message)
    } finally {
      setCreatingDelivery(false)
    }
  }

  if (loading) return <p className="text-gray-400 text-center py-12">読み込み中…</p>

  return (
    <div className="space-y-3">
      {/* タイトル + PDF読込ボタン（タイトル直右に） */}
      <div className="flex items-center flex-wrap gap-3">
        <h1 className="text-lg font-bold text-gray-900" style={{ fontSize: 20, fontWeight: 800, color: "#111827", margin: 0 }}>
          📦 仕入納品（仕入先からの入荷登録）
          <span className="ml-2 text-xs font-normal text-gray-400">手打ち or PDF読込 ・ 商品マスタは自動更新</span>
        </h1>
        <a href="/admin/receiving-from-po"
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-bold text-emerald-700 bg-emerald-100 hover:bg-emerald-200 transition-colors"
          title="発注書の商品が届いたら1クリックで入荷処理">
          ⚡ 発注書から入荷（簡単）
        </a>
        <a href="/admin/receipt-slips" className="px-3 py-1.5 rounded text-sm font-bold text-emerald-700 border-2 border-emerald-600 bg-white">仕入れをまとめて直す</a>
        <a href="/admin/receivings"
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-bold text-blue-700 bg-blue-100 hover:bg-blue-200 transition-colors"
          title="過去の入荷履歴を一覧表示">
          📋 入荷履歴一覧
        </a>
        <a href="/admin/receiving/csv-import"
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-bold text-blue-700 bg-blue-100 hover:bg-blue-200 transition-colors"
          title="外部システムの仕入日報CSVをまとめて登録">
          📥 CSV取り込み
        </a>
        <a href="/admin/supplier-invoices"
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-bold text-purple-700 bg-purple-100 hover:bg-purple-200 transition-colors"
          title="月末の仕入先請求書と入荷データを付け合わせ">
          🔍 月次請求書 付け合わせ
        </a>
        <label
          htmlFor="pdf-upload"
          className={"flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-bold cursor-pointer transition-colors " + (parsing ? "bg-gray-300 text-gray-600 cursor-wait" : "bg-blue-600 text-white hover:bg-blue-700")}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          {parsing ? `AI解析中…${parseProgress ? " " + parseProgress : ""}` : "📄 PDF / 📷 写真 / Excel から読込"}
        </label>
        <input
          id="pdf-upload"
          type="file"
          accept="application/pdf,image/*,.xlsx,.xls,.csv"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) uploadAndParse(f)
            e.target.value = ""
          }}
          className="hidden"
          disabled={parsing}
        />
      </div>

      {/* 解析結果バナー */}
      {parseError && (
        <div className="rounded-lg p-3" style={{ border: "1px solid #fca5a5", background: "#fff1f2" }}>
          <p className="text-sm font-bold text-red-700 mb-1">⚠ PDF解析失敗</p>
          <pre className="text-xs text-red-600 whitespace-pre-wrap break-all max-h-40 overflow-auto">{parseError}</pre>
        </div>
      )}
      {slipQueue.length > 1 && (
        <div className="rounded-lg p-3 flex items-center gap-2 flex-wrap" style={{ border: "1px solid #93c5fd", background: "#eff6ff" }}>
          <span className="text-sm font-bold text-blue-800">伝票 {slipIdx + 1} / {slipQueue.length} 枚目</span>
          <select value={slipIdx} onChange={e => { const i = Number(e.target.value); setSlipIdx(i); setPostReceiveResult(null); applySlip(slipQueue[i], false, "") }}
            className="px-2 py-1 border border-blue-200 rounded text-xs bg-white max-w-[260px]" title="伝票を選んで、その伝票に移る">
            {slipQueue.map((sl, i) => <option key={i} value={i}>{i + 1}. {sl.invoice_number || "(番号なし)"} {sl.invoice_date || ""}（{Array.isArray(sl.items) ? sl.items.length : 0}行）</option>)}
          </select>
          <span className="text-xs text-blue-700">確認して「仕入登録」したら、次の伝票へ進みます。戻ると、読み取った内容に戻ります（入力し直した内容は、残りません）</span>
          <div className="ml-auto flex gap-1">
            <button className="px-3 py-1.5 rounded-lg text-sm font-bold bg-white text-blue-700 border border-blue-300 disabled:opacity-40"
              disabled={slipIdx <= 0}
              onClick={() => { const i = slipIdx - 1; setSlipIdx(i); setPostReceiveResult(null); applySlip(slipQueue[i], false, "") }}>
              ← 前の伝票へ
            </button>
            <button className="px-3 py-1.5 rounded-lg text-sm font-bold bg-blue-600 text-white disabled:opacity-40"
              disabled={slipIdx + 1 >= slipQueue.length}
              onClick={() => { const i = slipIdx + 1; setSlipIdx(i); setPostReceiveResult(null); applySlip(slipQueue[i], false, "") }}>
              次の伝票へ →
            </button>
          </div>
        </div>
      )}
      {parsedMeta && (
        <div className="rounded-lg p-3" style={{
          border: `2px solid ${(parsedMeta.itemCount ?? 0) > 0 ? "#059669" : "#f59e0b"}`,
          background: (parsedMeta.itemCount ?? 0) > 0 ? "#f0fdf4" : "#fffbeb"
        }}>
          <div className="flex items-start justify-between gap-2">
            <div className="flex-1 min-w-0">
              <p className="text-sm font-bold" style={{ color: (parsedMeta.itemCount ?? 0) > 0 ? "#065f46" : "#92400e" }}>
                {(parsedMeta.itemCount ?? 0) > 0 ? `✅ 解析成功 — ${parsedMeta.itemCount}行を下の表に反映` : "⚠ 解析成功（明細が抽出できませんでした）"}
              </p>
              <p className="text-xs text-gray-600 mt-0.5">
                {parsedMeta.supplier_name && `仕入先: ${parsedMeta.supplier_name}　`}
                {parsedMeta.invoice_number && `伝票No: ${parsedMeta.invoice_number}　`}
                {parsedMeta.total && `合計: ${fmtYen(parsedMeta.total)}`}
              </p>
              {(parsedMeta.itemCount ?? 0) > 0 && (
                <p className="text-xs mt-1.5 text-emerald-800">
                  ① 下の表で内容確認・修正　② 仕入先・入荷日を確認　③ 右下の <strong>「仕入登録」ボタン</strong> を押す
                </p>
              )}
              {/* 常にrawJSONを折り畳みで表示（明細0件のとき特に役立つ） */}
              <details className="mt-2">
                <summary className="text-xs cursor-pointer text-gray-400 hover:text-gray-600">▶ Claudeの返答（JSON）を確認</summary>
                <pre className="mt-1 text-xs bg-white p-2 rounded border border-gray-200 overflow-auto max-h-60 text-gray-700 whitespace-pre-wrap break-all">{parsedMeta.rawJson}</pre>
              </details>
            </div>
            <button onClick={() => setParsedMeta(null)} className="text-gray-400 hover:text-gray-600 text-lg leading-none shrink-0">✕</button>
          </div>
        </div>
      )}

      {/* 仕入登録後の「これで出荷可能になった注文」自動通知 */}
      {postReceiveResult && (
        <div className="bg-emerald-50 rounded-lg p-3" style={{ border: "2px solid #10b981" }}>
          <div className="flex items-center justify-between mb-2">
            <h2 className="text-sm font-bold text-emerald-900">
              ✅ 仕入登録完了 ({postReceiveResult.receivedRows}行 / {fmtYen(postReceiveResult.totalAmount)})
            </h2>
            <button
              onClick={() => setPostReceiveResult(null)}
              className="text-xs text-gray-500 hover:text-gray-700">✕ 閉じる</button>
          </div>

          {postReceiveResult.byClinic.length > 0 && (
            <div className="bg-white rounded p-2 mb-3" style={{ border: "2px solid #10b981" }}>
              <p className="text-xs font-bold text-emerald-900 mb-1">
                ① 医院ごとに、金額を確かめて、納品書を作る <span className="font-normal text-gray-500">（届けられる商品だけで、納品書になります。残りは注文に残ります）</span>
              </p>
              {postReceiveResult.byClinic.map((c) => (
                <div key={c.clinicId} className="flex items-center justify-between text-xs py-1.5 border-b border-gray-100 last:border-0 gap-2">
                  <span className="min-w-0">
                    <strong>{c.clinicName}</strong>
                    <span className="ml-2 text-emerald-700 font-bold">{c.ready > 0 ? `納品できる ${c.ready}件` : ""}</span>
                    {c.waiting > 0 && <span className="ml-2 text-amber-700">{c.ready > 0 ? "／" : ""}一部だけ届いた {c.waiting}件</span>}
                  </span>
                  {deliveredClinics.includes(c.clinicId) && <span className="shrink-0 text-[12px] font-bold text-emerald-700">✓ 納品書 作成済み</span>}
                  <a href={`/admin/delivery-easy?clinic=${encodeURIComponent(c.clinicId)}&from=${encodeURIComponent("/admin/receiving?restore=1")}`}
                    className="shrink-0 px-3 py-1 text-[12px] font-bold rounded bg-emerald-600 text-white hover:bg-emerald-700">
                    📄 納品書を作る（金額を確認）
                  </a>
                </div>
              ))}
            </div>
          )}

          {postReceiveResult.nowShippable.length === 0 && postReceiveResult.partiallyImpacted === 0 && (
            <p className="text-xs text-emerald-800">
              入庫商品を待っていた未納品注文はありませんでした。
            </p>
          )}

          {postReceiveResult.nowShippable.length > 0 && (
            <div>
              <p className="text-xs font-bold text-emerald-900 mb-1">
                🚚 これで出荷可能になった注文 <span className="text-base">{postReceiveResult.nowShippable.length}件</span>
              </p>
              <div className="bg-white rounded p-2 mb-2 max-h-64 overflow-auto" style={{ border: "1px solid #d1fae5" }}>
                {postReceiveResult.nowShippable.map((o) => {
                  const done = deliveredOrderIds.has(o.orderId)
                  return (
                    <div key={o.orderId} className="flex items-center justify-between text-xs py-1 border-b border-gray-100 last:border-0 gap-2">
                      <span className="flex items-center gap-2 min-w-0">
                        {done && <span className="text-emerald-600 font-bold shrink-0">✓</span>}
                        <strong className={done ? "text-gray-400 line-through" : ""}>{o.clinicName}</strong>
                        <span className="text-gray-500 font-mono text-[11px]">{o.deliveryNumber}</span>
                        <span className="text-gray-400 text-[11px]">{o.itemCount}品</span>
                      </span>
                      <span className="flex items-center gap-2 shrink-0">
                        <span className="font-bold tabular-nums">{fmtYen(o.totalPrice)}</span>
                        {done ? (
                          <span className="px-2 py-0.5 text-[11px] text-emerald-700 bg-emerald-100 rounded font-bold">納品書作成済み</span>
                        ) : (
                          <button
                            onClick={() => createDeliveryNote([o.orderId])}
                            disabled={creatingDelivery}
                            className="px-2 py-0.5 text-[11px] font-bold rounded border border-blue-400 text-blue-700 bg-blue-50 hover:bg-blue-100 disabled:opacity-50"
                          >
                            📄 納品書作成
                          </button>
                        )}
                      </span>
                    </div>
                  )
                })}
              </div>
              {/* 未作成の注文だけ対象にするボタン群 */}
              {(() => {
                const undelivered = postReceiveResult.nowShippable.filter(o => !deliveredOrderIds.has(o.orderId))
                return (
                  <div className="flex flex-wrap gap-2">
                    {undelivered.length > 0 && (
                      <button
                        onClick={() => createDeliveryNote(undelivered.map(o => o.orderId))}
                        disabled={creatingDelivery}
                        className="px-3 py-1.5 bg-blue-600 text-white text-xs font-bold rounded hover:bg-blue-700 disabled:opacity-50"
                      >
                        📄 全件一括で納品書作成（{undelivered.length}件）
                      </button>
                    )}
                    <button
                      onClick={() => {
                        window.location.href = "/admin/delivery-easy"
                      }}
                      className="px-3 py-1.5 bg-emerald-600 text-white text-xs font-bold rounded hover:bg-emerald-700"
                    >
                      → 納品書を作る（{postReceiveResult.nowShippable.length}件）
                    </button>
                  </div>
                )
              })()}
            </div>
          )}

          {postReceiveResult.unregistered.length > 0 && (
            <div className="mt-3 rounded p-2" style={{ border: "1px solid #fde68a", background: "#fffbeb" }}>
              <p className="text-xs font-bold text-amber-900 mb-1">
                📝 待っている医院注文が見つからない入荷 {postReceiveResult.unregistered.length}品
              </p>
              <p className="text-[11px] text-amber-800 mb-1.5">
                紙・電話で受けた注文でデントハブに未入力の場合は、ここから注文登録＋納品書発行ができます（自社在庫の補充分なら不要です）。
              </p>
              <ul className="text-[12px] text-gray-700 mb-2 space-y-0.5">
                {postReceiveResult.unregistered.map((l) => (
                  <li key={l.productId}>・{l.name} ×{l.qty}</li>
                ))}
              </ul>
              <a
                href={`/admin/orders/new?mode=paper&items=${postReceiveResult.unregistered.map((l) => `${l.productId}:${l.qty}`).join(";")}&from=${encodeURIComponent(fromPath)}`}
                className="inline-block px-3 py-1.5 bg-amber-500 text-white text-xs font-bold rounded hover:bg-amber-600"
              >
                📝 紙注文として登録して納品書を作成
              </a>
            </div>
          )}

          {postReceiveResult.partiallyImpacted > 0 && (
            <p className="text-[13px] text-amber-700 mt-2">
              ⚠ 入庫商品を含むがまだ他の品が在庫不足の注文: {postReceiveResult.partiallyImpacted}件（追加入荷待ち）
            </p>
          )}
        </div>
      )}

      {/* 共通設定 */}
      <div className="bg-white rounded-lg p-3" style={{ border: "1px solid #e8eaed" }}>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <div>
            <label className="block text-[12px] text-gray-500 mb-0.5 font-bold">仕入先</label>
            <SupplierSearchSelect suppliers={suppliers} value={supplierId} onChange={setSupplierId} />
            {supplierId && (
              <p className="text-[11px] text-gray-400 mt-0.5" title="仕入登録を確定するたびに、この仕入先の表記と商品の組を覚えます。次回から、突き合わせの最優先で使います">🧠 この仕入先で覚えた記録: {aliasMap.size}件{rows.some(r => r.pdfName) ? `（いまの読み込み: ${rows.filter(r => r.pdfName && learnedProduct(r)).length}/${rows.filter(r => r.pdfName).length}行が、覚えた記録で一致）` : ""}</p>
            )}
          </div>
          <div>
            <label className="block text-[12px] text-gray-500 mb-0.5 font-bold">入荷日</label>
            <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="w-full px-2 py-1.5 border border-gray-200 rounded text-sm bg-white" />
          </div>
        </div>
      </div>

      {/* 入力表 */}
      <div id="receiving-table" className="bg-white rounded overflow-auto" style={{ border: "1px solid #d0d0d0" }}>
        <table className="w-full text-xs" style={{ borderCollapse: "collapse" }}>
          <thead className="sticky top-0 bg-gray-100">
            <tr className="text-[12px] text-gray-700 font-bold border-b-2 border-gray-300">
              <th className="px-1.5 py-1.5 text-center w-8">#</th>
              <th className="px-1.5 py-1.5 text-left">商品名</th>
              <th className="px-1.5 py-1.5 text-left w-32">JAN / 商品コード</th>
              <th className="px-1.5 py-1.5 text-right w-16">数量</th>
              <th className="px-1.5 py-1.5 text-right w-20">単価</th>
              <th className="px-1.5 py-1.5 text-right w-20" title="定価。入れると、商品マスタの定価も更新されます">定価</th>
              <th className="px-1.5 py-1.5 text-right w-24">小計</th>
              <th className="px-1.5 py-1.5 text-center w-12" title="1パックを N個に分割（小計固定）">分割</th>
              <th className="px-1.5 py-1.5 text-left w-28">メモ</th>
              <th className="px-1.5 py-1.5 text-center w-8"></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, i) => {
              const qty = Number(row.quantity || 0)
              const price = Number(row.unitPrice || 0)
              const subtotal = price * qty
              const existing = findProduct(row)
              const similar = existing ? [] : findSimilarProducts(row)
              const isPdfRow = !!(row.supplierJan || row.supplierCode)

              // 小計を直接編集 → 単価 = 小計 / 数量
              const onSubtotalChange = (v: string) => {
                const newSub = Number(v.replace(/[^\d.]/g, "")) || 0
                if (qty > 0) {
                  const newPrice = newSub / qty
                  updateRow(i, { unitPrice: String(Math.round(newPrice * 100) / 100) })
                }
              }

              // ばらす: 1パックを N個に分割 → 数量×N、単価÷N、小計同じ
              const split = () => {
                if (qty <= 0) { alert("先に数量を入力してください"); return }
                const factor = Number(prompt(`「${row.productName}」を何個に分割しますか？\n例: 1パック → 10個 で在庫管理したい場合は 10\n（小計は変わらず、単価が ${fmtYen(price)} → ${fmtYen(price / 10)} のように調整されます）`, "10"))
                if (!factor || factor <= 0) return
                updateRow(i, {
                  quantity: String(qty * factor),
                  unitPrice: String(Math.round((price / factor) * 100) / 100),
                  ...(Number(row.listPrice) > 0 ? { listPrice: String(Math.round((Number(row.listPrice) / factor) * 100) / 100) } : {}),
                })
              }

              return (
                <tr key={i} title={learnedProduct(row) ? "覚えた記録で、この商品に一致しました（この仕入先で、前に選んだ商品）" : undefined} className={"border-b border-gray-100 " + (existing ? "bg-emerald-50/30" : isPdfRow && row.productName ? "bg-yellow-50/40" : "")}>
                  <td className="px-1.5 py-0.5 text-center text-gray-400">{i + 1}</td>
                  <td className="px-1.5 py-0.5 relative">
                    <input
                      value={row.productName}
                      onChange={(e) => { updateRow(i, { productName: e.target.value, productId: "", forceNew: false, matchOk: false }); setPickerRow(i) }}
                      onFocus={() => setPickerRow(i)}
                      onBlur={() => setTimeout(() => setPickerRow((cur) => cur === i ? null : cur), 150)}
                      placeholder="商品名（入力して商品マスタから選択）"
                      className="w-full px-1.5 py-0.5 border border-gray-200 rounded text-[12px]"
                    />
                    {pickerRow === i && row.productName.trim() && (() => {
                      const k = normKey(row.productName)
                      const cands = products.filter((p) => normKey(p.name).includes(k) || normKey(p.product_code).includes(k)).slice(0, 8)
                      if (cands.length === 0) return null
                      return (
                        <div className="absolute z-20 left-0 right-0 mt-0.5 bg-white border border-gray-200 rounded shadow-lg max-h-56 overflow-auto">
                          {cands.map((p) => (
                            <button key={p.id} type="button"
                              onMouseDown={(e) => { e.preventDefault(); updateRow(i, { productName: p.name, productId: p.id }); setPickerRow(null) }}
                              className="block w-full text-left px-2 py-1 text-[12px] hover:bg-blue-50 border-b border-gray-100">
                              <div className="font-semibold">{p.name}</div>
                              <div className="text-[11px] text-gray-400">{p.product_code || "コードなし"} ／ 在庫 {Number(p.stock || 0)}{p.manufacturer ? ` ／ ${p.manufacturer}` : ""}</div>
                            </button>
                          ))}
                        </div>
                      )
                    })()}
                    {row.productId && <div className="text-[11px] text-emerald-700 mt-0.5">✓ 商品マスタを手動選択済み</div>}
                    {codeMatchSuspicious(row, existing) && (
                      <div className="text-[11px] text-red-600 font-bold mt-0.5">
                        ⚠ 品番で「{existing!.name}」に一致しましたが、商品名が大きく違います。別の商品かもしれません。
                        <button type="button" onClick={() => updateRow(i, { matchOk: true })} className="ml-1.5 px-1.5 py-0.5 rounded border border-red-300 bg-white text-red-700 hover:bg-red-50">この商品でOK</button>
                        （違うときは、商品名の欄で、正しい商品を選んでください）
                      </div>
                    )}
                    {row.autoPack ? <div className="text-[11px] text-indigo-600 mt-0.5" title="この仕入先の、この商品は、前に、ばらして登録したため、同じ換算を当てました。違う場合は、数量・単価を直してください">⚙ 覚えた換算 ×{row.autoPack}（読取 数量{row.pdfQty}・単価{row.pdfPrice}）</div> : null}
                    {row.pdfName && row.pdfName !== row.productName && <div className="text-[11px] text-gray-400 mt-0.5">読取名: {row.pdfName}</div>}
                    {row.packSize && <div className="text-[11px] text-gray-400 mt-0.5">入数: {row.packSize}</div>}
                    {row.productName && !existing && similar.length > 0 && !row.forceNew && <div className="text-[11px] text-red-600 font-bold mt-0.5">⚠ 似た商品があります。下から商品を選ぶか、「新規として登録」を押してください（押さないと、登録できません）</div>}
                    {row.productName && !existing && (similar.length === 0 || row.forceNew) && <div className="text-[11px] text-yellow-700 mt-0.5">⚡ 新規商品として登録されます{!row.supplierCode ? "（自社コードを、自動で付けます）" : ""}</div>}
                    {similar.length > 0 && (
                      <div className="text-[11px] text-amber-700 mt-0.5">
                        ⚠ もしかして:{" "}
                        {similar.map((p, si) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => updateRow(i, { productName: p.name, productId: p.id })}
                            className="underline hover:text-amber-900 mr-1.5"
                            title="クリックしてこの商品を選択（重複登録防止）"
                          >
                            {p.name}{si < similar.length - 1 ? "、" : ""}
                          </button>
                        ))}
                        <button type="button" onClick={() => updateRow(i, { forceNew: !row.forceNew })}
                          className={"ml-1 px-1.5 py-0.5 rounded border text-[11px] font-bold " + (row.forceNew ? "bg-emerald-50 border-emerald-300 text-emerald-700" : "bg-white border-amber-300 text-amber-800 hover:bg-amber-50")}
                          title="似た商品は、別の商品です。新しい商品として登録します">
                          {row.forceNew ? "✓ 新規として登録（取り消す）" : "新規として登録"}
                        </button>
                      </div>
                    )}
                  </td>
                  <td className="px-1.5 py-0.5 text-[12px] text-gray-500">
                    {row.supplierJan && <div>{row.supplierJan}</div>}
                    {row.supplierCode && <div>{row.supplierCode}</div>}
                  </td>
                  <td className="px-1.5 py-0.5">
                    <input type="number" value={row.quantity} onChange={(e) => updateRow(i, { quantity: e.target.value })} className="w-full px-1 py-0.5 border border-gray-200 rounded text-right text-[12px]" title="数量 = 在庫に加算される数" />
                  </td>
                  <td className="px-1.5 py-0.5">
                    <input
                      type="text"
                      inputMode="decimal"
                      value={row.unitPrice ? Number(row.unitPrice).toLocaleString("ja-JP", { maximumFractionDigits: 2 }) : ""}
                      onChange={(e) => updateRow(i, { unitPrice: e.target.value.replace(/[^\d.]/g, "") })}
                      placeholder="¥"
                      className="w-full px-1 py-0.5 border border-gray-200 rounded text-right text-[12px]"
                    />
                  </td>
                  <td className="px-1.5 py-0.5">
                    <input
                      type="text"
                      inputMode="decimal"
                      value={row.listPrice ? Number(row.listPrice).toLocaleString("ja-JP", { maximumFractionDigits: 2 }) : ""}
                      onChange={(e) => updateRow(i, { listPrice: e.target.value.replace(/[^0-9.]/g, "") })}
                      placeholder={existing?.price ? `マスタ ${Number(existing.price).toLocaleString("ja-JP")}` : "¥"}
                      className="w-full px-1 py-0.5 border border-gray-200 rounded text-right text-[12px]"
                      title="定価。入れると、商品マスタの定価も、この値に更新されます（空欄のときは、マスタの定価は変わりません）"
                    />
                  </td>
                  <td className="px-1.5 py-0.5">
                    <input
                      type="text"
                      inputMode="numeric"
                      value={subtotal > 0 ? Math.round(subtotal).toLocaleString("ja-JP") : ""}
                      onChange={(e) => onSubtotalChange(e.target.value)}
                      placeholder="¥"
                      className="w-full px-1 py-0.5 border border-gray-200 rounded text-right text-[12px] font-bold"
                      title="小計を編集すると単価が自動逆算（数量固定）"
                    />
                  </td>
                  <td className="px-1.5 py-0.5 text-center">
                    <button onClick={split} disabled={qty <= 0} className="text-[12px] px-1.5 py-0.5 bg-blue-50 text-blue-700 rounded hover:bg-blue-100 disabled:opacity-30" title="1パックを複数個に分割（小計固定）">📦 分割</button>
                  </td>
                  <td className="px-1.5 py-0.5">
                    <input value={row.memo} onChange={(e) => updateRow(i, { memo: e.target.value })} placeholder="伝票No等" className="w-full px-1 py-0.5 border border-gray-200 rounded text-[12px]" />
                  </td>
                  <td className="px-1.5 py-0.5 text-center">
                    <button onClick={() => removeRow(i)} className="text-red-500 hover:text-red-700 text-base leading-none">×</button>
                  </td>
                </tr>
              )
            })}
          </tbody>
          <tfoot className="bg-gray-50 sticky bottom-0">
            <tr className="border-t-2 border-gray-300">
              <td colSpan={6} className="px-2 py-2 text-right text-xs font-bold text-gray-700">合計</td>
              <td className="px-2 py-2 text-right text-base font-bold text-gray-900">{fmtYen(totalAmount)}</td>
              <td colSpan={3}></td>
            </tr>
          </tfoot>
        </table>
      </div>

      {/* 凡例 + アクション */}
      <div className="bg-white rounded-lg p-3 sticky bottom-0" style={{ border: "1px solid #e8eaed" }}>
        <div className="flex items-center gap-3 text-[12px] text-gray-600 mb-2 flex-wrap">
          <span><span className="inline-block w-3 h-3 bg-emerald-50 border border-emerald-200 mr-1 align-middle"></span>商品マスタ既存</span>
          <span><span className="inline-block w-3 h-3 bg-yellow-50 border border-yellow-200 mr-1 align-middle"></span>新規作成される</span>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <button onClick={addRow} className="px-3 py-1.5 border border-gray-200 rounded text-xs">＋ 行を追加</button>
          <button onClick={clearAll} className="px-3 py-1.5 border border-gray-200 rounded text-xs text-gray-500">クリア</button>
          <label className="flex items-center gap-1 text-xs text-gray-600 ml-2">
            <input type="checkbox" checked={updateCost} onChange={(e) => setUpdateCost(e.target.checked)} />
            商品マスタの仕入価格も更新
          </label>
          <div className="flex-1 text-xs text-gray-500 text-right">
            有効: <strong className="text-gray-900">{validRows.length}行</strong> / 合計: <strong className="text-gray-900">{fmtYen(totalAmount)}</strong>
          </div>
          <button onClick={teachOnly} disabled={submitting || teaching || !supplierId || validRows.length === 0}
            title="過去の納品書を読み込んで、納品書の表記と商品の組だけを覚えさせます。在庫・仕入履歴は変わりません"
            className="px-4 py-3 rounded-lg bg-white text-indigo-700 border border-indigo-300 font-bold text-sm disabled:opacity-40">
            {teaching ? "覚えています…" : "🧠 覚えさせるだけ"}
          </button>
          <button onClick={submitAll} disabled={submitting || validRows.length === 0} className="px-6 py-3 rounded-lg bg-gray-900 text-white font-bold text-sm disabled:opacity-50">
            {submitting ? `登録中… ${progress.done}/${progress.total}` : `${validRows.length}行 仕入登録`}
          </button>
        </div>
      </div>

      {logs.length > 0 && (
        <div className="bg-white rounded-lg p-3" style={{ border: "1px solid #e8eaed" }}>
          <p className="text-xs font-bold text-gray-500 mb-2">登録結果</p>
          <div className="space-y-1 max-h-48 overflow-auto text-[13px]">
            {logs.map((l, i) => (
              <div key={i} className={l.startsWith("✓") ? "text-emerald-700" : l.startsWith("+") ? "text-blue-700" : "text-red-700"}>{l}</div>
            ))}
          </div>
        </div>
      )}

      <details className="bg-white rounded-lg p-3" style={{ border: "1px solid #e8eaed" }}>
        <summary className="text-xs font-bold text-gray-500 cursor-pointer">直近の入荷履歴 (最新20件)</summary>
        <div className="mt-2 space-y-1 max-h-64 overflow-auto">
          {recent.map((rc) => {
            const product = products.find((p) => p.id === rc.product_id)
            const supplier = suppliers.find((s) => s.id === rc.supplier_id)
            return (
              <div key={rc.id} className="flex items-center justify-between py-1.5 px-2 text-[13px] border-b border-gray-100">
                <div className="flex-1 min-w-0">
                  <span className="font-semibold">{product?.name || "—"}</span>
                  <span className="text-gray-400 ml-2">{parseDbDate(rc.created_at).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
                  {supplier && <span className="text-gray-400 ml-2">/ {supplier.name}</span>}
                </div>
                <div className="flex items-center gap-3 text-right shrink-0">
                  {rc.unit_price && <span className="text-gray-500">@{fmtYen(rc.unit_price)}</span>}
                  <span className="font-bold w-12">+{rc.quantity}</span>
                </div>
              </div>
            )
          })}
        </div>
      </details>
    </div>
  )
}
