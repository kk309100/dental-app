import { supabase } from "@/lib/supabase"

// 自社の商品コードは「9999＋6桁の連番」（数字だけ）。9999900000以降は別用途なので数えない
export async function nextAutoCode(skip = 0): Promise<string> {
  const { data, error } = await supabase.from("products").select("product_code").like("product_code", "9999%").lt("product_code", "9999900000").order("product_code", { ascending: false }).limit(50)
  if (error) throw new Error(error.message)
  let max = 0
  for (const p of data || []) { const m = String(p.product_code || "").match(/^9999(\d{6})$/); if (m) max = Math.max(max, Number(m[1])) }
  return "9999" + String(max + 1 + skip).padStart(6, "0")
}
