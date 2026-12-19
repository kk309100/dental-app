export type HandoffLine = { productId: string; quantity: number }

const KEY = "denthub:cartHandoff"

export function putCartHandoff(lines: HandoffLine[]) {
  try { sessionStorage.setItem(KEY, JSON.stringify(lines)) } catch {}
}

export function takeCartHandoff(): HandoffLine[] {
  try {
    const raw = sessionStorage.getItem(KEY)
    if (!raw) return []
    sessionStorage.removeItem(KEY)
    const v = JSON.parse(raw)
    if (!Array.isArray(v)) return []
    return v.filter((x) => x && typeof x.productId === "string" && Number(x.quantity) > 0)
      .map((x) => ({ productId: x.productId, quantity: Math.floor(Number(x.quantity)) }))
  } catch { return [] }
}
