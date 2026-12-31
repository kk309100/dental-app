"use client"

// 一覧の中で、数字をその場で直す欄。Enter か、欄の外を押すと保存。Esc で元に戻す。
import { useRef, useState } from "react"

export default function InlineNumber({ value, min, onSave, label }: { value: number; min: number; onSave: (n: number) => Promise<boolean>; label: string }) {
  const [text, setText] = useState<string | null>(null)   // null は、入力していないとき
  const [busy, setBusy] = useState(false)
  const cancelled = useRef(false)

  async function commit() {
    const t = text
    if (t === null) return
    const n = Number(t)
    if (cancelled.current || t === "" || !Number.isFinite(n) || n < min || n === value) { setText(null); return }
    setBusy(true)
    try { await onSave(n) } finally { setBusy(false); setText(null) }
  }

  return (
    <input type="text" inputMode="decimal" autoComplete="off" aria-label={label} title="クリックして直せます（Enterで保存）"
      value={text ?? String(value)} disabled={busy}
      onClick={e => e.stopPropagation()}
      onFocus={e => { cancelled.current = false; setText(String(value)); e.target.select() }}
      onChange={e => setText(e.target.value.normalize("NFKC").replace(/[^\d.]/g, ""))}
      onKeyDown={e => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur()
        if (e.key === "Escape") { cancelled.current = true; e.currentTarget.blur() }
      }}
      onBlur={commit}
      className="w-20 px-1 py-0.5 border border-gray-200 rounded text-right tabular-nums bg-white hover:border-blue-400 disabled:opacity-50" />
  )
}
