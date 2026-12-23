// 管理スキャン画面の「読み取りリスト」を、この端末に保存しておくためのキー。
// 画面を閉じたり、ページが読み直されたりしても、読み取った商品が消えないようにする。
export const SCAN_LIST_KEY = "denthub:adminScanRows"

export function clearScanList() {
  try { localStorage.removeItem(SCAN_LIST_KEY) } catch { /* 保存が使えない端末 */ }
}
