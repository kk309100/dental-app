"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { romajiAlt } from "@/lib/romaji"
import { supabase } from "@/lib/supabase"
import Link from "next/link"
import { parseCSV } from "@/lib/csv"

// ── 型 ─────────────────────────────────────────────────────────────────
type Clinic = {
  id: string
  name: string
  clinic_code?: string | null
  corporate_name?: string | null
  contact?: string | null
  phone?: string | null
  address?: string | null
  email?: string | null
  sales_rep?: string | null
  closing_day?: string | null
  clinic_type?: string | null
  payment_method?: string | null
  badge_label?: string | null
  price_mode?: string | null
  price_rate?: number | null
  created_at?: string
}

type Form = {
  name: string
  clinic_code: string
  corporate_name: string
  contact: string
  phone: string
  address: string
  email: string
  sales_rep: string
  closing_day: string
  clinic_type: string
  payment_method: string
  badge_label: string
  price_mode: string
  price_rate: string
}

const empty: Form = {
  name: "",
  clinic_code: "",
  corporate_name: "",
  contact: "",
  phone: "",
  address: "",
  email: "",
  sales_rep: "",
  closing_day: "月末",
  clinic_type: "",
  payment_method: "振込",
  badge_label: "",
  price_mode: "",
  price_rate: "",
}

const CLOSING_DAYS = ["月末", "20日", "15日", "10日", "5日", "その他"]
const CLINIC_TYPES = [
  { v: "", label: "自動判定（名前から歯科を検出）" },
  { v: "dental", label: "歯科医院（「医）」を付ける）" },
  { v: "company", label: "会社・法人（「医）」なし）" },
  { v: "person", label: "個人（「医）」なし）" },
  { v: "other", label: "その他（「医）」なし）" },
]

export default function AdminClinicsPage() {
  const [clinics, setClinics] = useState<Clinic[]>([])
  const hasBadgeCol = clinics.length > 0 && "badge_label" in (clinics[0] as object)   // 列が追加済みか（SQL実行済みか）
  const hasPriceCol = clinics.length > 0 && "price_mode" in (clinics[0] as object)
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState("")
  const [showForm, setShowForm] = useState(false)
  const [editId, setEditId] = useState<string | null>(null)
  const [form, setForm] = useState<Form>(empty)
  const [saving, setSaving] = useState(false)
  const [errMsg, setErrMsg] = useState("")
  const [importing, setImporting] = useState(false)
  const [importMsg, setImportMsg] = useState("")
  // ログイン設定関連
  const [clinicProfiles, setClinicProfiles] = useState<Map<string, string>>(new Map())
  const [formLoginCode, setFormLoginCode] = useState("")
  const [loginModal, setLoginModal] = useState<{ clinicId: string; clinicName: string } | null>(null)
  const [loginCode, setLoginCode] = useState("")
  const [loginSaving, setLoginSaving] = useState(false)
  const [loginErr, setLoginErr] = useState("")
  const [loginDone, setLoginDone] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => { fetchData() }, [])

  async function fetchData(opts?: { silent?: boolean }) {
    if (!opts?.silent) setLoading(true)
    const [{ data, error }, { data: profiles }] = await Promise.all([
      supabase.from("clinics").select("*").order("name", { ascending: true }),
      supabase.from("profiles").select("clinic_id, login_code").eq("role", "clinic"),
    ])
    if (error) setErrMsg(`読込エラー: ${error.message}`)
    setClinics(data || [])
    const map = new Map<string, string>()
    profiles?.forEach((p: any) => {
      if (p.clinic_id) map.set(p.clinic_id, p.login_code ?? "")
    })
    setClinicProfiles(map)
    if (!opts?.silent) setLoading(false)
  }

  // 半角全角統一の検索
  const filtered = useMemo(() => {
    const k = norm(search)
    const k2 = romajiAlt(search) ? norm(romajiAlt(search)!) : ""   // ローマ字入力でもカタカナ名を探せるように
    if (!k) return clinics
    // 数字だけの検索は「医院コード」の前方一致とみなす
    // （そうしないと "1" が "21"「31" 等どこかに"1"を含むコード全部にヒットして絞り込めない）
    if (/^\d+$/.test(k)) {
      return clinics.filter((c) => (c.clinic_code || "").startsWith(k))
    }
    return clinics.filter((c) => {
      const target = norm(`${c.name} ${c.clinic_code || ""} ${c.corporate_name || ""} ${c.contact || ""} ${c.sales_rep || ""}`)
      return target.includes(k) || (!!k2 && target.includes(k2))
    })
  }, [clinics, search])

  // 重複検出: 名前 (NFKC正規化) で同じものが2件以上
  const duplicates = useMemo(() => {
    const m = new Map<string, Clinic[]>()
    clinics.forEach((c) => {
      const k = norm(c.name)
      if (!k) return
      if (!m.has(k)) m.set(k, [])
      m.get(k)!.push(c)
    })
    return Array.from(m.entries()).filter(([, arr]) => arr.length >= 2)
  }, [clinics])

  function openAdd() {
    setForm(empty)
    setFormLoginCode("")
    setEditId(null)
    setErrMsg("")
    setShowForm(true)
  }

  function openLoginModal(c: Clinic) {
    setLoginCode(clinicProfiles.get(c.id) ?? "")
    setLoginErr("")
    setLoginDone(false)
    setLoginModal({ clinicId: c.id, clinicName: c.name })
  }

  function openEdit(c: Clinic) {
    setForm({
      name: c.name || "",
      clinic_code: c.clinic_code || "",
      corporate_name: c.corporate_name || "",
      contact: c.contact || "",
      phone: c.phone || "",
      address: c.address || "",
      email: c.email || "",
      sales_rep: c.sales_rep || "",
      closing_day: c.closing_day || "月末",
      clinic_type: c.clinic_type || "",
      payment_method: c.payment_method || "振込",
      badge_label: c.badge_label || "",
      price_mode: c.price_mode || "",
      price_rate: c.price_rate != null ? String(c.price_rate) : "",
    })
    setEditId(c.id)
    setErrMsg("")
    setShowForm(true)
  }

  async function save() {
    if (!form.name.trim()) {
      setErrMsg("医院名を入力してください")
      return
    }
    const code = formLoginCode.trim()
    if (!editId && code && code.length < 6) {
      setErrMsg("ログインパスワードは6文字以上にしてください")
      return
    }
    setSaving(true)
    setErrMsg("")
    try {
      const { badge_label, price_mode, price_rate, ...formNoBadge } = form
      const rateNum = Number(price_rate)
      const priceFields = hasPriceCol ? { price_mode: price_mode && rateNum > 0 ? price_mode : null, price_rate: price_mode && rateNum > 0 ? rateNum : null } : {}
      const payload = { ...(hasBadgeCol ? { ...formNoBadge, badge_label: badge_label.trim() || null } : formNoBadge), ...priceFields }
      if (editId) {
        const { error } = await supabase.from("clinics").update(payload).eq("id", editId)
        if (error) throw error
      } else {
        const { data: inserted, error } = await supabase.from("clinics").insert(payload).select("id").single()
        if (error) throw error

        // ログインパスワードが指定されていればアカウント作成
        if (code && inserted?.id) {
          const { data: { session } } = await supabase.auth.getSession()
          const token = session?.access_token
          if (token) {
            const res = await fetch("/api/admin/create-clinic-user", {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
              body: JSON.stringify({ clinicId: inserted.id, loginCode: code }),
            })
            const json = await res.json()
            if (!res.ok) {
              setErrMsg(`医院は作成されましたが、ログイン設定に失敗しました: ${json.error}`)
              setSaving(false)
              setShowForm(false)
              await fetchData({ silent: true })
              return
            }
          }
        }
      }
      setShowForm(false)
      await fetchData({ silent: true })
    } catch (e) {
      setErrMsg(`保存失敗: ${(e as Error).message}`)
    } finally {
      setSaving(false)
    }
  }

  async function saveLoginCode() {
    if (!loginModal) return
    const code = loginCode.trim()
    if (code.length < 6) { setLoginErr("パスワードは6文字以上にしてください"); return }

    setLoginSaving(true)
    setLoginErr("")
    setLoginDone(false)

    const { data: { session } } = await supabase.auth.getSession()
    const token = session?.access_token
    if (!token) { setLoginErr("セッションが切れています。再ログインしてください。"); setLoginSaving(false); return }

    const res = await fetch("/api/admin/create-clinic-user", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ clinicId: loginModal.clinicId, loginCode: code }),
    })
    const json = await res.json()
    if (!res.ok) {
      setLoginErr(json.error)
      setLoginSaving(false)
      return
    }

    // ローカルの状態を更新
    setClinicProfiles((prev) => {
      const next = new Map(prev)
      next.set(loginModal.clinicId, code)
      return next
    })
    setLoginDone(true)
    setLoginSaving(false)
    setTimeout(() => {
      setLoginModal(null)
      setLoginDone(false)
    }, 1500)
  }

  async function del(id: string, name: string) {
    if (!confirm(`「${name}」を削除します。よろしいですか？\n\n※ 関連する注文がある場合は削除できません。`)) return
    const { error } = await supabase.from("clinics").delete().eq("id", id)
    if (error) {
      alert(`削除失敗: ${error.message}\n\n※ この医院を参照している注文が残っている可能性があります。`)
      return
    }
    fetchData({ silent: true })
  }

  async function importCSV(file: File) {
    setImporting(true)
    setImportMsg("")
    try {
      const text = await file.text()
      const rows = parseCSV(text)
      if (rows.length === 0) { setImportMsg("CSVが空です"); setImporting(false); return }

      // ヘッダ名を柔軟にマッチ（日本語/英語）
      const pickKey = (r: Record<string, string>, ...keys: string[]) => {
        for (const k of keys) if (r[k] !== undefined && r[k] !== "") return r[k]
        return ""
      }

      const existingByName = new Map(clinics.map((c) => [norm(c.name), c]))
      let created = 0, updated = 0, skipped = 0
      const errors: string[] = []

      for (const r of rows) {
        const name = pickKey(r, "医院名", "name").trim()
        if (!name) { skipped++; continue }
        const payload: Record<string, string | null> = {
          name,
          clinic_code: pickKey(r, "得意先コード", "医院コード", "clinic_code") || null,
          corporate_name: pickKey(r, "法人名", "corporate_name") || null,
          contact: pickKey(r, "先方担当", "contact") || null,
          phone: pickKey(r, "電話", "電話番号", "phone") || null,
          email: pickKey(r, "メール", "メールアドレス", "email") || null,
          sales_rep: pickKey(r, "自社担当", "営業担当", "sales_rep") || null,
          closing_day: pickKey(r, "締日", "closing_day") || "月末",
          address: pickKey(r, "住所", "address") || null,
          clinic_type: pickKey(r, "種別", "clinic_type") || null,
        }
        const existing = existingByName.get(norm(name))
        if (existing) {
          const { error } = await supabase.from("clinics").update(payload).eq("id", existing.id)
          if (error) { errors.push(`${name}: ${error.message}`); continue }
          updated++
        } else {
          const { error } = await supabase.from("clinics").insert(payload)
          if (error) { errors.push(`${name}: ${error.message}`); continue }
          created++
        }
      }

      let msg = `✅ 取込完了: 新規${created}件 / 更新${updated}件 / スキップ${skipped}件`
      if (errors.length) msg += `\n⚠ エラー${errors.length}件: ${errors.slice(0, 3).join(" / ")}`
      setImportMsg(msg)
      await fetchData({ silent: true })
    } catch (e) {
      setImportMsg(`取込失敗: ${(e as Error).message}`)
    } finally {
      setImporting(false)
      if (fileRef.current) fileRef.current.value = ""
    }
  }

  function downloadCSV() {
    const rows: string[][] = [
      ["医院コード", "医院名", "法人名", "先方担当", "電話", "メール", "自社担当", "締日", "住所", "種別"],
      ...clinics.map((c) => [
        c.clinic_code || "",
        c.name || "",
        c.corporate_name || "",
        c.contact || "",
        c.phone || "",
        c.email || "",
        c.sales_rep || "",
        c.closing_day || "",
        c.address || "",
        c.clinic_type || "",
      ]),
    ]
    const csv = "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\n")
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" })
    const a = document.createElement("a")
    a.href = URL.createObjectURL(blob)
    a.download = "医院一覧.csv"
    a.click()
  }

  if (loading) return <p className="text-gray-400 text-center py-12">読み込み中…</p>

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h1 className="text-lg font-bold text-gray-900" style={{ fontSize: 20, fontWeight: 800, color: "#111827", margin: 0 }}>
          医院管理
          <span className="ml-2 text-xs font-normal text-gray-400">該当 {filtered.length}/全{clinics.length}件</span>
        </h1>
        <div className="flex items-center gap-2">
          <input ref={fileRef} type="file" accept=".csv,text/csv" style={{ display: "none" }}
            onChange={(e) => { const f = e.target.files?.[0]; if (f) importCSV(f) }} />
          <button onClick={() => fileRef.current?.click()} disabled={importing}
            className="text-sm px-3 py-2 bg-white border border-gray-200 rounded hover:bg-gray-50">
            {importing ? "取込中…" : "📥 CSV取込"}
          </button>
          <button onClick={downloadCSV} className="text-sm px-3 py-2 bg-white border border-gray-200 rounded hover:bg-gray-50">📤 CSV出力</button>
          <button onClick={openAdd} className="text-sm px-3 py-2 bg-emerald-600 text-white font-bold rounded hover:bg-emerald-700">＋ 医院を追加</button>
        </div>
      </div>

      {importMsg && (
        <div className="text-xs px-3 py-2 rounded whitespace-pre-line"
          style={{ background: importMsg.startsWith("✅") ? "#ecfdf5" : "#fff5f5", color: importMsg.startsWith("✅") ? "#065f46" : "#dc2626", border: "1px solid " + (importMsg.startsWith("✅") ? "#bbf7d0" : "#fcc") }}>
          {importMsg}
        </div>
      )}

      {duplicates.length > 0 && (
        <div className="text-xs px-3 py-2 rounded bg-amber-50 text-amber-700" style={{ border: "1px solid #fde68a" }}>
          ⚠ 同名の医院が {duplicates.length} 組あります:
          {duplicates.slice(0, 5).map(([name, arr]) => (
            <span key={name} style={{ marginLeft: 8 }}>「{arr[0].name}」×{arr.length}</span>
          ))}
          {duplicates.length > 5 && <span> 他</span>}
        </div>
      )}

      <div className="bg-gray-50 p-2 rounded-lg" style={{ border: "1px solid #e8eaed" }}>
        <input lang="ja"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="医院名・医院コード・法人名・担当で検索（半角/全角OK）"
          className="w-full px-2.5 py-1.5 border border-gray-200 rounded text-sm bg-white"
        />
      </div>

      {errMsg && <div className="text-xs px-3 py-2 rounded bg-red-50 text-red-700" style={{ border: "1px solid #fcc" }}>{errMsg}</div>}

      {/* 高密度テーブル */}
      <div className="bg-white rounded overflow-auto" style={{ border: "1px solid #d0d0d0", maxHeight: "calc(100vh - 200px)" }}>
        <table className="w-full text-xs" style={{ borderCollapse: "collapse" }}>
          <thead className="sticky top-0 bg-gray-100">
            <tr className="text-[12px] text-gray-700 font-bold border-b-2 border-gray-300">
              <th className="px-2 py-1.5 text-left whitespace-nowrap w-20">コード</th>
              <th className="px-2 py-1.5 text-left whitespace-nowrap">医院名</th>
              <th className="px-2 py-1.5 text-left whitespace-nowrap w-32">法人名</th>
              <th className="px-2 py-1.5 text-left whitespace-nowrap w-24">先方担当</th>
              <th className="px-2 py-1.5 text-left whitespace-nowrap w-24">営業担当</th>
              <th className="px-2 py-1.5 text-left whitespace-nowrap w-32">電話</th>
              <th className="px-2 py-1.5 text-center whitespace-nowrap w-20">締日</th>
              <th className="px-2 py-1.5 text-center whitespace-nowrap w-24">決済</th>
              <th className="px-2 py-1.5 text-left">住所</th>
              <th className="px-2 py-1.5 text-center whitespace-nowrap w-24">操作</th>
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr><td colSpan={10} className="px-4 py-8 text-center text-gray-400">
                {search ? "該当なし" : "医院がまだ登録されていません"}
              </td></tr>
            ) : filtered.map((c, i) => (
              <tr key={c.id} className={"border-b border-gray-100 hover:bg-blue-50/40 " + (i % 2 === 0 ? "" : "bg-gray-50/30")}>
                <td className="px-2 py-1.5 text-[12px] text-gray-500 whitespace-nowrap font-mono">{c.clinic_code || "—"}</td>
                <td className="px-2 py-1.5 font-bold text-gray-900 whitespace-nowrap">{c.name}</td>
                <td className="px-2 py-1.5 text-[12px] text-gray-600 whitespace-nowrap">{c.corporate_name || "—"}</td>
                <td className="px-2 py-1.5 text-[12px] text-gray-600 whitespace-nowrap">{c.contact || "—"}</td>
                <td className="px-2 py-1.5 text-[12px] text-gray-600 whitespace-nowrap">{c.sales_rep || "—"}</td>
                <td className="px-2 py-1.5 text-[12px] text-gray-600 whitespace-nowrap font-mono">{c.phone || "—"}</td>
                <td className="px-2 py-1.5 text-center text-[12px] text-gray-600 whitespace-nowrap">{c.closing_day || "月末"}</td>
                <td className="px-2 py-1.5 text-center whitespace-nowrap">
                  {c.payment_method ? (
                    <span className="text-[12px] font-bold px-1.5 py-0.5 rounded"
                      style={{
                        background: c.payment_method === "カード" ? "#fee2e2" : c.payment_method === "現金" ? "#dcfce7" : "#dbeafe",
                        color: c.payment_method === "カード" ? "#b91c1c" : c.payment_method === "現金" ? "#15803d" : "#1e40af",
                      }}>
                      {c.payment_method}
                    </span>
                  ) : <span className="text-[12px] text-gray-400">—</span>}
                </td>
                <td className="px-2 py-1.5 text-[12px] text-gray-500" style={{ maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={c.address || ""}>
                  {c.address || "—"}
                </td>
                <td className="px-2 py-1.5 text-center whitespace-nowrap">
                  <button onClick={() => openEdit(c)} className="text-[12px] px-1.5 py-0.5 border border-gray-200 rounded hover:bg-gray-50 text-gray-600 mr-1">編集</button>
                  <button
                    onClick={() => openLoginModal(c)}
                    className="text-[12px] px-1.5 py-0.5 border rounded mr-1"
                    style={{
                      background: clinicProfiles.has(c.id) ? "#dcfce7" : "#f9fafb",
                      border: clinicProfiles.has(c.id) ? "1px solid #bbf7d0" : "1px solid #e5e7eb",
                      color: clinicProfiles.has(c.id) ? "#15803d" : "#6b7280",
                    }}
                    title={clinicProfiles.has(c.id) ? `現在のPW: ${clinicProfiles.get(c.id)}` : "ログインパスワードを設定"}
                  >
                    {clinicProfiles.has(c.id) ? "🔑" : "PW"}
                  </button>
                  <button onClick={() => del(c.id, c.name)} className="text-[12px] px-1.5 py-0.5 border border-red-200 bg-red-50 rounded hover:bg-red-100 text-red-700">削除</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* ログイン設定モーダル */}
      {loginModal && (
        <div style={overlay} onClick={() => setLoginModal(null)}>
          <div style={{ ...modal, maxWidth: 400 }} onClick={(e) => e.stopPropagation()}>
            <div style={modalHeader}>
              <h2 style={{ margin: 0, fontSize: 16 }}>🔑 ログイン設定</h2>
              <button onClick={() => setLoginModal(null)} style={btnClose}>×</button>
            </div>
            <div style={{ padding: 20 }}>
              <p style={{ margin: "0 0 12px", fontSize: 13, color: "#555" }}>
                <strong>{loginModal.clinicName}</strong> のログインパスワードを設定します。<br />
                医院スタッフはこのパスワード1つだけでログインできます。
              </p>
              {clinicProfiles.has(loginModal.clinicId) && (
                <div style={{ marginBottom: 10, padding: "6px 10px", background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: 6, fontSize: 12, color: "#166534" }}>
                  現在のPW：<code style={{ background: "#dcfce7", padding: "1px 6px", borderRadius: 4 }}>{clinicProfiles.get(loginModal.clinicId)}</code>
                </div>
              )}
              {loginErr && <div style={errBox}>{loginErr}</div>}
              {loginDone && <div style={{ padding: 10, background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: 6, color: "#15803d", fontSize: 13, marginBottom: 10 }}>✅ 設定しました</div>}
              <div style={{ display: "flex", gap: 8 }}>
                <input
                  type="text"
                  value={loginCode}
                  onChange={(e) => setLoginCode(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") saveLoginCode() }}
                  placeholder={clinicProfiles.has(loginModal.clinicId) ? "新しいパスワード（6文字以上）" : "パスワードを設定（6文字以上）"}
                  style={{ ...fieldInput, flex: 1 }}
                  autoFocus
                />
                <button
                  onClick={saveLoginCode}
                  disabled={loginSaving || loginDone}
                  style={{ ...btnDark, whiteSpace: "nowrap", background: loginDone ? "#059669" : "#111", cursor: loginSaving ? "not-allowed" : "pointer" }}
                >
                  {loginDone ? "✓ 完了" : loginSaving ? "設定中…" : "設定する"}
                </button>
              </div>
              <p style={{ margin: "8px 0 0", fontSize: 11, color: "#9ca3af" }}>
                英数字・記号を組み合わせた6文字以上のパスワードを推奨します。
              </p>
            </div>
          </div>
        </div>
      )}

      {/* フォーム モーダル */}
      {showForm && (
        <div style={overlay} onClick={() => setShowForm(false)}>
          <div style={modal} onClick={(e) => e.stopPropagation()}>
            <div style={modalHeader}>
              <h2 style={{ margin: 0, fontSize: 18 }}>{editId ? "医院を編集" : "医院を追加"}</h2>
              <button onClick={() => setShowForm(false)} style={btnClose}>×</button>
            </div>
            <div style={{ padding: 20 }}>
              {errMsg && <div style={errBox}>{errMsg}</div>}
              <Field label="医院名 *" value={form.name} onChange={(v) => setForm((f) => ({ ...f, name: v }))} />
              <Field label="医院コード" value={form.clinic_code} onChange={(v) => setForm((f) => ({ ...f, clinic_code: v }))} />
              <Field label="法人名" value={form.corporate_name} onChange={(v) => setForm((f) => ({ ...f, corporate_name: v }))} />
              <Field label="先方担当者" value={form.contact} onChange={(v) => setForm((f) => ({ ...f, contact: v }))} />
              <Field label="自社営業担当" value={form.sales_rep} onChange={(v) => setForm((f) => ({ ...f, sales_rep: v }))} />
              <Field label="電話番号" value={form.phone} onChange={(v) => setForm((f) => ({ ...f, phone: v }))} />
              <Field label="メールアドレス" value={form.email} onChange={(v) => setForm((f) => ({ ...f, email: v }))} />
              <Field label="住所" value={form.address} onChange={(v) => setForm((f) => ({ ...f, address: v }))} />

              <div style={fieldWrap}>
                <label style={fieldLabel}>締日</label>
                <select
                  value={form.closing_day}
                  onChange={(e) => setForm((f) => ({ ...f, closing_day: e.target.value }))}
                  style={fieldInput}
                >
                  {CLOSING_DAYS.map((d) => <option key={d}>{d}</option>)}
                </select>
              </div>

              <div style={fieldWrap}>
                <label style={fieldLabel}>得意先種別（納品書宛名に影響）</label>
                <select
                  value={form.clinic_type}
                  onChange={(e) => setForm((f) => ({ ...f, clinic_type: e.target.value }))}
                  style={fieldInput}
                >
                  {CLINIC_TYPES.map((t) => <option key={t.v} value={t.v}>{t.label}</option>)}
                </select>
              </div>

              <div style={fieldWrap}>
                <label style={fieldLabel}>価格の決め方（注文で、商品を選んだとき、販売価格が自動で入ります）</label>
                {hasPriceCol ? (
                  <>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <select value={form.price_mode} onChange={(e) => setForm((f) => ({ ...f, price_mode: e.target.value }))} style={{ ...fieldInput, flex: 1 }}>
                        <option value="">決めない（定価）</option>
                        <option value="rate">定価の ○%（掛け率）</option>
                        <option value="margin">仕入値に ○% 上乗せ</option>
                      </select>
                      <input type="number" min={0} step="0.1" value={form.price_rate} disabled={!form.price_mode}
                        onChange={(e) => setForm((f) => ({ ...f, price_rate: e.target.value }))}
                        placeholder={form.price_mode === "margin" ? "例: 25" : "例: 85"} style={{ ...fieldInput, width: 90, textAlign: "right" }} />
                      <span style={{ fontSize: 13 }}>%</span>
                    </div>
                    <div style={{ fontSize: 11, color: "#6b7280", marginTop: 3 }}>
                      例: 「定価の ○%」で 85 → 定価 × 0.85。「仕入値に ○% 上乗せ」で 25 → 仕入値 × 1.25。
                      その医院の、その商品の価格を、すでに記憶している場合は、そちらが先に使われます。
                    </div>
                  </>
                ) : (
                  <div style={{ fontSize: 12, color: "#92400e", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 6, padding: "6px 10px" }}>
                    この機能を使うには、データベースの設定（SQL）を、1回実行する必要があります。
                  </div>
                )}
              </div>

              <div style={fieldWrap}>
                <label style={fieldLabel}>バッジの文字（注文管理の医院名の隣に、紫色で出ます）</label>
                {hasBadgeCol ? (
                  <>
                    <input
                      value={form.badge_label}
                      onChange={(e) => setForm((f) => ({ ...f, badge_label: e.target.value }))}
                      placeholder="例: 個人分 ／ 要注意 ／ 至急対応 ／ 月末締め"
                      maxLength={20}
                      style={fieldInput}
                    />
                    <div style={{ fontSize: 11, color: "#6b7280", marginTop: 3 }}>
                      空欄のときは、医院名の末尾が「個人分」の場合だけ、自動で「個人分」と出ます。納品書・請求書には出ません。
                    </div>
                  </>
                ) : (
                  <div style={{ fontSize: 12, color: "#92400e", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: 6, padding: "6px 10px" }}>
                    この機能を使うには、データベースの設定（SQL）を、1回実行する必要があります。
                  </div>
                )}
              </div>

              <div style={fieldWrap}>
                <label style={fieldLabel}>決済方法（請求書にスタンプ表示）</label>
                <select
                  value={form.payment_method}
                  onChange={(e) => setForm((f) => ({ ...f, payment_method: e.target.value }))}
                  style={fieldInput}
                >
                  <option value="振込">振込</option>
                  <option value="カード">カード（請求書に「カード決済」スタンプ）</option>
                  <option value="現金">現金</option>
                  <option value="口座引落">口座引落</option>
                  <option value="その他">その他</option>
                </select>
              </div>

              {/* 新規追加時のみログインパスワード欄を表示 */}
              {!editId && (
                <div style={{ ...fieldWrap, marginTop: 16, padding: "12px 14px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: 8 }}>
                  <label style={{ ...fieldLabel, color: "#475569" }}>ログインパスワード（任意）</label>
                  <input
                    type="text"
                    value={formLoginCode}
                    onChange={(e) => setFormLoginCode(e.target.value)}
                    placeholder="6文字以上（省略可・後から設定も可）"
                    style={fieldInput}
                  />
                  <p style={{ margin: "4px 0 0", fontSize: 11, color: "#94a3b8" }}>
                    入力すると医院スタッフがこのパスワードでログインできるようになります。後からでも設定できます（一覧の🔑ボタン）。
                  </p>
                </div>
              )}

              <div style={{ display: "flex", gap: 8, marginTop: 16 }}>
                <button onClick={save} style={btnDark} disabled={saving}>{saving ? "保存中…" : "保存"}</button>
                <button onClick={() => setShowForm(false)} style={btnGray} disabled={saving}>キャンセル</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

// ── サブコンポーネント ──────────────────────────────────────────────
function Field({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div style={fieldWrap}>
      <label style={fieldLabel}>{label}</label>
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        style={fieldInput}
      />
    </div>
  )
}

// ── 補助関数 ──────────────────────────────────────────────────────────
function norm(v: string) {
  return String(v || "").toLowerCase().normalize("NFKC")
}

function csvCell(s: string) {
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`
  return s
}

// ── スタイル ──────────────────────────────────────────────────────────
const page: React.CSSProperties = { maxWidth: 960, margin: "0 auto", padding: 20 }
const back: React.CSSProperties = { padding: "6px 12px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", marginBottom: 16, cursor: "pointer" }
const header: React.CSSProperties = { display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12, marginBottom: 12 }
const btnDark: React.CSSProperties = { padding: "8px 16px", borderRadius: 8, border: "none", background: "#111", color: "#fff", fontSize: 13, fontWeight: 700, cursor: "pointer" }
const btnGray: React.CSSProperties = { padding: "8px 14px", borderRadius: 8, border: "1px solid #ddd", background: "#f7f7f7", fontSize: 13, cursor: "pointer", color: "#333" }
const btnEdit: React.CSSProperties = { padding: "5px 12px", borderRadius: 6, border: "1px solid #ddd", background: "#fff", fontSize: 12, cursor: "pointer", color: "#333" }
const btnDel: React.CSSProperties = { padding: "5px 12px", borderRadius: 6, border: "1px solid #fcc", background: "#fff5f5", fontSize: 12, cursor: "pointer", color: "#dc2626" }
const btnClose: React.CSSProperties = { background: "none", border: "none", fontSize: 24, color: "#999", cursor: "pointer", padding: 0, lineHeight: 1 }
const searchInput: React.CSSProperties = { width: "100%", padding: "10px 14px", borderRadius: 8, border: "1px solid #ddd", fontSize: 13, marginBottom: 12, boxSizing: "border-box" }
const tableWrap: React.CSSProperties = { display: "flex", flexDirection: "column", gap: 8 }
const card: React.CSSProperties = { background: "#fff", border: "1px solid #eee", borderRadius: 10, padding: 14, display: "flex", gap: 12, alignItems: "flex-start", flexWrap: "wrap" }
const cardName: React.CSSProperties = { fontSize: 15, fontWeight: 700, margin: 0, color: "#111" }
const cardSub: React.CSSProperties = { fontSize: 11, color: "#777", margin: "2px 0 0" }
const cardMeta: React.CSSProperties = { display: "flex", gap: 10, flexWrap: "wrap", marginTop: 6, fontSize: 11, color: "#555", alignItems: "center" }
const cardAddr: React.CSSProperties = { fontSize: 11, color: "#777", margin: "4px 0 0" }
const badge: React.CSSProperties = { padding: "2px 8px", borderRadius: 99, background: "#f3f4f6", fontSize: 10, color: "#555", fontWeight: 600 }
const badgeGray: React.CSSProperties = { padding: "2px 8px", borderRadius: 99, background: "#fafafa", border: "1px solid #eee", fontSize: 10, color: "#666" }
const overlay: React.CSSProperties = { position: "fixed", inset: 0, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "flex-start", justifyContent: "center", paddingTop: 40, zIndex: 50 }
const modal: React.CSSProperties = { background: "#fff", borderRadius: 12, width: "100%", maxWidth: 480, maxHeight: "85vh", overflowY: "auto", boxShadow: "0 8px 24px rgba(0,0,0,0.2)" }
const modalHeader: React.CSSProperties = { display: "flex", justifyContent: "space-between", alignItems: "center", padding: "14px 20px", borderBottom: "1px solid #eee" }
const fieldWrap: React.CSSProperties = { marginBottom: 10 }
const fieldLabel: React.CSSProperties = { display: "block", fontSize: 13, color: "#777", marginBottom: 4, fontWeight: 600 }
const fieldInput: React.CSSProperties = { width: "100%", padding: "8px 12px", borderRadius: 6, border: "1px solid #ddd", fontSize: 14, boxSizing: "border-box", background: "#fff" }
const errBox: React.CSSProperties = { padding: 10, background: "#fff5f5", border: "1px solid #fcc", borderRadius: 6, color: "#dc2626", fontSize: 12, marginBottom: 12 }
