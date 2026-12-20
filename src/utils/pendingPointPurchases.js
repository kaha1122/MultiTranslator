// 포인트 구매 적립 재시도 줄. (App.jsx 에서 옮김 — 2026-12-19, 내용 변화 없음)

// ── 포인트 구매 적립 재시도 큐 ─────────────────────────────────────────────────
//   [2026-06-18 근본수정] 적립은 RC webhook 의 app_user_id(옛 익명 uid 로 오염됨)가 아니라,
//   인증된 현재 Firebase uid 로 서버 /api/confirm-point-purchase 를 호출해 수행한다. 구매 직후
//   confirm 이 실패(네트워크 등)하면 txId 를 localStorage 에 적재 → 다음 앱 실행 시 재시도한다.
//   localStorage 사용(네이티브 플러그인 X) → Capgo OTA 로 즉시 배포 가능.
const PENDING_POINTS_KEY = 'pendingPointPurchases';
export const getPendingPointTx = () => {
  try { return JSON.parse(localStorage.getItem(PENDING_POINTS_KEY) || '[]'); }
  catch { return []; }
};
export const addPendingPointTx = (txId) => {
  if (!txId) return;
  try {
    const set = new Set(getPendingPointTx());
    set.add(String(txId));
    localStorage.setItem(PENDING_POINTS_KEY, JSON.stringify([...set]));
  } catch (e) { console.warn('[BuyPoints] queue save failed:', e?.message); }
};
export const removePendingPointTx = (txId) => {
  try {
    const next = getPendingPointTx().filter((t) => t !== String(txId));
    localStorage.setItem(PENDING_POINTS_KEY, JSON.stringify(next));
  } catch (e) { console.warn('[BuyPoints] queue clear failed:', e?.message); }
};
