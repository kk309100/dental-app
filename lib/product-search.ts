// 商品検索の共通処理。products.search_key（全角半角・ひらがな/カタカナ・空白の違いを無視した列）で探す。
// 「%」「_」は消さずに1文字一致として扱う（35%過酸化水素水 など）。
export function productSearchTokens(q: string): string[] {
  return String(q || "").normalize("NFKC").toLowerCase()
    .split(/\s+/).filter(Boolean)
    .map(t => t.replace(/[ぁ-ん]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60)).replace(/[%_]/g, "_"))
}

// supabase の products クエリに、空白区切りの全語を含む条件を足す
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function applyProductSearch<T extends { ilike: (col: string, pat: string) => any }>(query: T, q: string): T {
  let out = query
  for (const tk of productSearchTokens(q)) out = out.ilike("search_key", `%${tk}%`)
  return out
}
