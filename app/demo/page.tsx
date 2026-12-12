"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"
import { supabase } from "@/lib/supabase"

export default function DemoLoginPage() {
  const router = useRouter()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  async function enter() {
    setLoading(true); setError("")
    try {
      const res = await fetch("/api/demo-login", { method: "POST" })
      const body = await res.json()
      if (!res.ok) throw new Error(body.error || "ログインできませんでした")
      const { error } = await supabase.auth.verifyOtp({ type: "magiclink", token_hash: body.token })
      if (error) throw new Error("ログインできませんでした: " + error.message)
      router.push("/admin")
    } catch (e) {
      setError((e as Error).message); setLoading(false)
    }
  }

  return (
    <main className="min-h-screen flex items-center justify-center p-5 bg-gray-50">
      <div className="w-full max-w-sm bg-white rounded-2xl shadow p-7 text-center space-y-4">
        <h1 className="text-xl font-bold text-gray-900">🦷 DentHub デモ</h1>
        <button onClick={enter} disabled={loading} className="w-full py-4 rounded-xl bg-emerald-600 text-white text-lg font-bold disabled:bg-gray-400">
          {loading ? "ログイン中..." : "管理者で入る"}
        </button>
        {error && <p className="text-red-600 text-sm">{error}</p>}
      </div>
    </main>
  )
}
