// 「保存しました」などの、押さなくても数秒で消える通知。画面を移っても残る。次の工程へのボタンを付けられる。
export function toast(message: string, next?: { href: string; label: string }) {
  if (typeof document === "undefined") return
  document.getElementById("dh-toast")?.remove()
  const box = document.createElement("div")
  box.id = "dh-toast"
  box.setAttribute("role", "status")
  box.style.cssText = "position:fixed;left:50%;top:72px;transform:translateX(-50%);z-index:1000;max-width:92vw;background:#065f46;color:#fff;padding:12px 16px;border-radius:12px;box-shadow:0 8px 24px rgba(0,0,0,.25);font-size:14px;font-weight:700;display:flex;gap:12px;align-items:center;flex-wrap:wrap"
  const text = document.createElement("span")
  text.style.whiteSpace = "pre-line"
  text.textContent = message
  box.appendChild(text)
  if (next) {
    const a = document.createElement("a")
    a.href = next.href
    a.textContent = next.label + " →"
    a.style.cssText = "background:#fff;color:#065f46;padding:6px 12px;border-radius:8px;text-decoration:none;white-space:nowrap"
    box.appendChild(a)
  }
  const close = document.createElement("button")
  close.type = "button"
  close.textContent = "×"
  close.setAttribute("aria-label", "閉じる")
  close.style.cssText = "background:none;border:none;color:#fff;font-size:18px;cursor:pointer"
  close.onclick = () => box.remove()
  box.appendChild(close)
  document.body.appendChild(box)
  setTimeout(() => box.remove(), next ? 12000 : 5000)
}
