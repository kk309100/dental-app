"use client"

// 納品書のQRを読むと開く画面（ログイン不要）
import { useEffect, useState } from "react"
import { useParams } from "next/navigation"

type Data = { clinic: string; number: string; deliveredOn: string; receivedAt: string | null; issue: string | null; items: { name: string; quantity: number }[] }

export default function ReceivePage() {
  const { token } = useParams<{ token: string }>()
  const [data, setData] = useState<Data | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [writing, setWriting] = useState(false)
  const [text, setText] = useState("")

  async function load() {
    const res = await fetch(`/api/receive/${token}`, { cache: "no-store" })
    const j = await res.json()
    if (!res.ok) { setError(j.error || "読み込めませんでした"); return }
    setData(j)
  }
  useEffect(() => { load().catch(() => setError("通信できませんでした")) }, [token])

  async function send(body: { action: string; text?: string }) {
    setBusy(true)
    try {
      const res = await fetch(`/api/receive/${token}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      const j = await res.json()
      if (!res.ok) { alert(j.error || "送れませんでした"); return }
      setWriting(false)
      await load()
    } catch { alert("通信できませんでした。もう一度お試しください") }
    finally { setBusy(false) }
  }

  if (error) return <p className="p-6 text-center text-lg">{error}</p>
  if (!data) return <p className="p-6 text-center text-lg text-gray-400">読み込み中…</p>

  const big = "w-full text-xl font-bold rounded-xl py-5 px-4 disabled:opacity-50"
  return (
    <div className="max-w-md mx-auto p-4 space-y-4">
      <h1 className="text-2xl font-extrabold">お届け内容の確認</h1>
      <p className="text-lg font-bold">{data.clinic} 様</p>
      <p className="text-sm text-gray-500">納品日 {data.deliveredOn}　{data.number}</p>
      <div className="rounded-xl border-2 border-gray-200 divide-y divide-gray-100">
        {data.items.map((i, n) => (
          <div key={n} className="flex justify-between gap-3 p-3 text-lg"><span>{i.name}</span><span className="font-bold shrink-0">×{i.quantity}</span></div>
        ))}
      </div>

      {data.receivedAt
        ? <p className="rounded-xl bg-emerald-50 p-4 text-center text-xl font-bold text-emerald-800">✓ 受け取りを確認しました<span className="block text-sm font-normal">{new Date(data.receivedAt).toLocaleString("ja-JP")}</span></p>
        : <button disabled={busy} onClick={() => send({ action: "received" })} className={big + " bg-emerald-600 text-white"}>受け取りました</button>}

      {data.issue && <p className="rounded-xl bg-amber-50 p-3 text-base">お知らせいただいた内容：{data.issue}</p>}
      {writing ? (
        <div className="space-y-2">
          <textarea value={text} onChange={e => setText(e.target.value)} rows={3} maxLength={500} placeholder="例：〇〇が1個足りません" className="w-full text-lg border-2 border-amber-400 rounded-xl p-3" />
          <button disabled={busy || !text.trim()} onClick={() => send({ action: "issue", text })} className={big + " bg-amber-500 text-white"}>送る</button>
          <button onClick={() => setWriting(false)} className="w-full text-base underline text-gray-600">やめる</button>
        </div>
      ) : (
        <button onClick={() => { setText(data.issue || ""); setWriting(true) }} className={big + " border-2 border-amber-500 text-amber-700 bg-white"}>違いがあります</button>
      )}
    </div>
  )
}
