"use client"

import { useEffect, useState } from "react"
import Link from "next/link"
import { loadDeliverable, makePendingSlips, type DeliverableClinic } from "@/lib/bulk-delivery"

// 入荷の画面の下に出る「納品できる商品を納品書にする」ボタン。refreshKey が変わると、数え直す。
export function BulkDeliveryBar({ refreshKey, onDone }: { refreshKey: number; onDone?: () => void }) {
  const [groups, setGroups] = useState<DeliverableClinic[]>([])
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ shipped: number; errors: string[] } | null>(null)

  useEffect(() => {
    let cancelled = false
    loadDeliverable().then(g => { if (!cancelled) setGroups(g) })
    return () => { cancelled = true }
  }, [refreshKey])

  const count = groups.reduce((s, g) => s + g.itemCount, 0)

  async function run() {
    if (busy) return
    setBusy(true)
    const latest = await loadDeliverable()   // 押した時点の在庫で、数え直す
    setGroups(latest)
    const list = latest.map(g => `・${g.clinicName}　${g.itemCount}品`).join("\n")
    if (latest.length === 0 || !confirm(`次の納品書を作ります。在庫が減り、注文は納品済みになります。価格は、あとで納品書管理で確定します。\n\n${list}\n\nよろしいですか？`)) { setBusy(false); return }
    setDone(await makePendingSlips(latest))
    setGroups(await loadDeliverable())
    setBusy(false)
    onDone?.()
  }

  if (groups.length === 0 && !done) return null
  return (
    <div className="sticky bottom-16 md:bottom-2 z-30 mt-4 rounded-xl border-2 border-emerald-500 bg-white p-3 shadow-lg space-y-2">
      {done && (
        <div className="space-y-1">
          {done.shipped > 0 && (
            <p className="font-bold text-emerald-800">✅ 納品書を作りました。　<Link href="/admin/deliveries" className="underline">納品書管理で価格を決める →</Link></p>
          )}
          {done.errors.map((e, i) => <p key={i} className="text-sm font-bold text-red-700">⚠ {e}</p>)}
        </div>
      )}
      {groups.length > 0 && (
        <button onClick={run} disabled={busy} className="w-full rounded-lg bg-emerald-600 text-white text-lg font-bold py-3 disabled:bg-gray-300">
          {busy ? "処理中…" : `🚚 納品できる商品を納品書にする（${groups.length}医院・${count}品）`}
        </button>
      )}
    </div>
  )
}
