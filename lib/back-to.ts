"use client"
import { usePathname, useSearchParams } from "next/navigation"

/** 今いる画面（検索条件も含む）を、次の画面へ渡すための「from=…」を返す。次の画面の保存・キャンセル後に、ここへ戻る */
export function useFromQuery(): string {
  const path = usePathname()
  const sp = useSearchParams()
  const q = sp ? sp.toString() : ""
  return "from=" + encodeURIComponent(path + (q ? "?" + q : ""))
}

/** from で渡された戻り先を、管理画面の中のものだけ受け取る（外部サイトなどへは飛ばさない） */
export function safeFrom(value: string | null | undefined): string | null {
  if (!value) return null
  return value.startsWith("/admin/") && !value.startsWith("//") ? value : null
}
