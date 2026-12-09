"use client"
import { useMemo, useRef, useState } from "react"

type S = { id: string; name: string; maker_name?: string | null }

// 全角半角・ひらがな/カタカナ・大文字小文字・空白の違いを無視して比べる
const key = (s: string) => String(s || "").normalize("NFKC").toLowerCase().replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60)).replace(/\s+/g, "")

// 仕入先を、文字を打って絞り込んで選ぶ入力欄
export default function SupplierSearchSelect({ suppliers, value, onChange, placeholder = "仕入先名を入力して探す" }: {
  suppliers: S[]; value: string; onChange: (id: string) => void; placeholder?: string
}) {
  const [q, setQ] = useState("")
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(0)
  const ref = useRef<HTMLInputElement>(null)
  const selected = suppliers.find(s => s.id === value)
  const list = useMemo(() => {
    const toks = String(q || "").normalize("NFKC").toLowerCase().split(/\s+/).filter(Boolean).map(key)
    if (toks.length === 0) return suppliers.slice(0, 50)
    return suppliers.filter(s => { const k = key(`${s.name} ${s.maker_name || ""}`); return toks.every(t => k.includes(t)) }).slice(0, 50)
  }, [q, suppliers])
  function pick(s: S) { onChange(s.id); setQ(""); setOpen(false); ref.current?.blur() }

  return (
    <div className="relative">
      <input ref={ref} value={open ? q : (selected ? selected.name + (selected.maker_name ? ` (${selected.maker_name})` : "") : "")}
        placeholder={placeholder}
        onFocus={() => { setOpen(true); setQ(""); setHi(0) }}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={e => { setQ(e.target.value); setHi(0); setOpen(true) }}
        onKeyDown={e => {
          if (e.key === "ArrowDown") { e.preventDefault(); setHi(h => Math.min(h + 1, list.length - 1)) }
          else if (e.key === "ArrowUp") { e.preventDefault(); setHi(h => Math.max(h - 1, 0)) }
          else if (e.key === "Enter") { e.preventDefault(); if (list[hi]) pick(list[hi]) }
          else if (e.key === "Escape") setOpen(false)
        }}
        className="w-full px-2 py-1.5 border border-gray-200 rounded text-sm bg-white pr-7" />
      {value && !open && (
        <button type="button" onClick={() => onChange("")} title="選択を外す" className="absolute right-1 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-700 px-1">×</button>
      )}
      {open && (
        <div className="absolute z-30 left-0 right-0 mt-1 max-h-64 overflow-auto bg-white border border-gray-200 rounded shadow-lg">
          {list.length === 0 && <div className="px-3 py-2 text-xs text-gray-400">該当する仕入先がありません</div>}
          {list.map((s, i) => (
            <div key={s.id} onMouseDown={e => { e.preventDefault(); pick(s) }} onMouseEnter={() => setHi(i)}
              className={`px-3 py-1.5 text-sm cursor-pointer ${i === hi ? "bg-blue-50" : ""} ${s.id === value ? "font-bold" : ""}`}>
              {s.name}{s.maker_name ? <span className="text-gray-400 text-xs"> ({s.maker_name})</span> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
