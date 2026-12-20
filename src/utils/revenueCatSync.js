// RevenueCat 사용자 맞추기. (App.jsx 에서 옮김 — 2026-12-19, 내용 변화 없음)

// [v2.1.16] RevenueCat appUserID 를 targetUid 로 강제 동기화.
//   RC 네이티브 캐시가 옛 익명 uid(앱 재설치 잔재)에 고정돼 결제가 잘못 귀속되던 사고 수정.
//   logIn 단독은 캐시 override 실패 가능 → logOut(저장된 appUserID 강제 클리어) 선행 후 logIn.
//   getAppUserID 로 전/후 검증 + 로깅(Safari Web Inspector 추적용). 반환: 동기화 후 실제 RC uid(실패 null).
export async function syncRevenueCatUser(Purchases, targetUid, tag) {
  try {
    const { appUserID: before } = await Purchases.getAppUserID();
    if (before === targetUid) { console.log(`[RC:${tag}] appUserID already current=${before}`); return before; }
    console.log(`[RC:${tag}] sync needed: cache=${before} want=${targetUid}`);
    try { await Purchases.logOut(); } catch (lo) { console.warn(`[RC:${tag}] logOut skip:`, lo?.message); }
    await Purchases.logIn({ appUserID: targetUid });
    const { appUserID: after } = await Purchases.getAppUserID();
    console.log(`[RC:${tag}] post-sync appUserID=${after} ${after === targetUid ? 'OK' : 'MISMATCH'}`);
    return after;
  } catch (e) { console.warn(`[RC:${tag}] sync error:`, e?.message); return null; }
}
