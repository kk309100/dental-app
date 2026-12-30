"use client"

import Link from "next/link"
import type { PoLineLink } from "@/lib/po-line-link"

// 入荷の画面で、その行が「どの医院の分か」をひと目で分かるようにする
export function PoLineLinkBadge({ link }: { link: PoLineLink }) {
  const base = "inline-flex flex-wrap items-center gap-x-2 rounded-md border px-2 py-0.5 text-[13px] font-bold"
  if (link.kind === "clinic") return (
    <span className={base + (link.cancelled ? " border-red-300 bg-red-50 text-red-700" : " border-blue-300 bg-blue-50 text-blue-800")}>
      <span>{link.cancelled ? "⚠ 取り消された注文：" : "🏥 "}{link.clinic}</span>
      <Link href={`/admin/orders/${link.orderId}/edit`} className="font-normal underline">注文 {link.number}（{link.status}）</Link>
    </span>
  )
  if (link.kind === "stock") return <span className={base + " border-gray-300 bg-gray-50 text-gray-600"}>📦 在庫の補充分</span>
  if (link.kind === "quote") return <span className={base + " border-blue-300 bg-blue-50 text-blue-800"}>🏥 {link.clinic}（見積の分）</span>
  if (link.kind === "missing") return <span className={base + " border-red-300 bg-red-50 text-red-700"}>⚠ {link.clinic || "医院"}の注文が見つかりません（削除・変更された可能性）</span>
  return <span className={base + " border-amber-300 bg-amber-50 text-amber-800"}>医院の注文との紐づきなし</span>
}
