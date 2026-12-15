const sortNoOf = (it: unknown): number => {
  const v = (it as { sort_no?: number | null } | null)?.sort_no
  return typeof v === "number" ? v : Number.MAX_SAFE_INTEGER
}

export function sortByInputOrder<T>(items: T[] | null | undefined): T[] {
  return (items ? [...items] : [])
    .map((it, idx) => ({ it, idx }))
    .sort((a, b) => {
      const x = sortNoOf(a.it)
      const y = sortNoOf(b.it)
      return x !== y ? x - y : a.idx - b.idx
    })
    .map(v => v.it)
}
