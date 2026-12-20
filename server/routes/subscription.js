const express = require('express');
const axios = require('axios');
const { admin, adminDb } = require('../config/firebase');
const { requireAuth, requireCronAuth } = require('../middleware/auth');

const router = express.Router();

const TOSS_SECRET_KEY = process.env.TOSS_SECRET_KEY;
const TOSS_AUTH_HEADER = () => 'Basic ' + Buffer.from(`${TOSS_SECRET_KEY}:`).toString('base64');
const REVENUECAT_SECRET_KEY = process.env.REVENUECAT_SECRET_KEY;
const REVENUECAT_API = 'https://api.revenuecat.com/v1';

// ── TossPayments 빌링키 발급 + 첫 결제 ──────────────────────────────────────
router.post('/api/toss-confirm-billing', requireAuth, async (req, res) => {
    const { authKey, customerKey, tier, planId, userEmail, currency = 'KRW' } = req.body;
    if (!authKey || !customerKey || !tier) {
        return res.status(400).json({ error: 'authKey, customerKey, tier are required' });
    }
    // 2026-06-11 보안: customerKey는 반드시 호출자 본인 — 타인 계정에 구독 상태를 쓰는 경로 차단.
    // (정상 클라 흐름에서 customerKey === uid 이므로 하위호환 영향 없음)
    if (customerKey !== req.uid) {
        return res.status(403).json({ error: 'customerKey must match authenticated user' });
    }

    // 2026-06-11 보안: planId 하나에서 tier/months/amount를 전부 도출하는 단일 권위 테이블.
    // 이전엔 결제금액은 planId, 부여 tier/months는 body 값을 그대로 써서
    // "pro 가격으로 premium 3개월" 조작이 가능했음.
    const PLAN_CONFIG = {
        // ⚠ 금액은 클라 표시가(UpgradeModal.jsx PLAN_CONFIGS_KRW/USD)·스토어 가격과 반드시 같아야 한다.
        //   2026-05-19 Pro 인상(₩4,990→₩9,000 / $3.49→$5.99) 때 클라만 고쳐 4개월 넘게 어긋나 있었다
        //   (화면 ₩9,000 · 실제 청구 ₩4,990 — 2026-09-30 토스 테스트 결제에서 발견). 가격을 바꿀 때는
        //   여기 + 아래 갱신용 AMOUNTS + 클라 PLAN_CONFIGS + 스토어(Play/App Store) 네 곳을 함께 고친다.
        pro_1:         { tier: 'pro',     months: 1, amount: 9000,  orderName: 'PronunFit Pro 1개월' },
        pro_3:         { tier: 'pro',     months: 3, amount: 22000, orderName: 'PronunFit Pro 3개월' },
        premium_1:     { tier: 'premium', months: 1, amount: 16990, orderName: 'PronunFit Premium 1개월' },
        premium_3:     { tier: 'premium', months: 3, amount: 35000, orderName: 'PronunFit Premium 3개월' },
        pro:           { tier: 'pro',     months: 1, amount: 9000,  orderName: 'PronunFit Pro' },
        premium:       { tier: 'premium', months: 1, amount: 16990, orderName: 'PronunFit Premium' },
        pro_1_usd:     { tier: 'pro',     months: 1, amount: 599,  orderName: 'PronunFit Pro 1 Month' },
        pro_3_usd:     { tier: 'pro',     months: 3, amount: 1499, orderName: 'PronunFit Pro 3 Months' },
        premium_1_usd: { tier: 'premium', months: 1, amount: 1099, orderName: 'PronunFit Premium 1 Month' },
        premium_3_usd: { tier: 'premium', months: 3, amount: 2499, orderName: 'PronunFit Premium 3 Months' },
    };
    const resolvedPlanId = planId || tier;
    const plan = PLAN_CONFIG[resolvedPlanId];
    if (!plan) return res.status(400).json({ error: `Unknown plan: ${resolvedPlanId}` });
    if (tier !== plan.tier) {
        console.warn(`[TossBilling] tier mismatch: body=${tier} plan=${plan.tier} (${resolvedPlanId}) uid=${req.uid}`);
        return res.status(400).json({ error: 'tier does not match planId' });
    }
    const isUSD = currency === 'USD';
    // USD 플랜은 cents 단위로 테이블 정의 → 달러 변환. KRW 플랜에 currency=USD를 보내는
    // 조작(금액 1/100)을 차단하기 위해 planId-통화 일치 강제.
    if (isUSD !== resolvedPlanId.endsWith('_usd')) {
        return res.status(400).json({ error: 'currency does not match planId' });
    }
    const amount = isUSD ? plan.amount / 100 : plan.amount;

    // 이메일 인증 확인 (서버 측 이중 체크)
    if (admin.apps.length) {
        try {
            const firebaseUser = await admin.auth().getUser(customerKey);
            if (!firebaseUser.emailVerified) {
                return res.status(403).json({ error: 'Email verification required before subscription' });
            }
        } catch (checkErr) {
            console.error('[TossBilling] emailVerified check failed:', checkErr.message);
        }
    }

    // 전화번호 인증 확인 (서버 측 이중 체크 — KRW 결제만)
    if (!isUSD && adminDb) {
        try {
            const userDoc = await adminDb.collection('users').doc(customerKey).get();
            if (!userDoc.exists || !userDoc.data()?.phoneVerified) {
                return res.status(403).json({ error: 'Phone verification required before subscription' });
            }
        } catch (checkErr) {
            console.error('[TossBilling] phoneVerified check failed:', checkErr.message);
        }
    }

    // 이중 결제 방지: RevenueCat 활성 구독이 있으면 Toss 결제 차단
    if (adminDb) {
        try {
            const userDoc = await adminDb.collection('users').doc(customerKey).get();
            const userData = userDoc.exists ? userDoc.data() : {};
            if ((userData.tier === 'pro' || userData.tier === 'premium') && userData.tierSource === 'revenuecat') {
                const expiresAt = userData.subscriptionExpiresAt?.toDate ? userData.subscriptionExpiresAt.toDate() : null;
                if (expiresAt && expiresAt > new Date()) {
                    return res.status(409).json({ error: 'Active subscription exists on app store. Please cancel it first.' });
                }
            }
        } catch (checkErr) {
            console.error('[TossBilling] duplicate subscription check failed:', checkErr.message);
        }
    }

    try {
        // 1단계: authKey로 빌링키 발급
        const billingRes = await axios.post(
            `https://api.tosspayments.com/v1/billing/authorizations/${authKey}`,
            { customerKey },
            { headers: { Authorization: TOSS_AUTH_HEADER() } }
        );
        const { billingKey } = billingRes.data;

        // 2단계: 빌링키로 결제
        const orderId = `order_${Date.now()}_${customerKey.slice(0, 8)}`;
        const orderName = plan.orderName;
        const paymentRes = await axios.post(
            `https://api.tosspayments.com/v1/billing/${billingKey}`,
            {
                customerKey,
                amount,
                orderId,
                orderName,
                customerEmail: userEmail || undefined,
                ...(isUSD && { currency: 'USD' }),
            },
            { headers: { Authorization: TOSS_AUTH_HEADER() } }
        );
        const paymentData = paymentRes.data;
        const traceId = paymentRes.headers['x-tosspayments-trace-id'] || null;

        // 3단계: orders 컬렉션에 주문 정보 저장
        //   [2026-12-19] 여기까지 왔으면 돈은 이미 받았다. 주문 기록 저장이 실패해도 아래 4단계(등급 반영)는
        //   계속 진행한다 — 예전에는 이 저장이 실패하면 "결제는 됐는데 등급은 그대로"로 끝났다.
        if (adminDb) {
            try {
            await adminDb.collection('orders').doc(orderId).set({
                orderId,
                paymentKey: paymentData.paymentKey || null,
                traceId,
                userId: customerKey,
                planId: resolvedPlanId,
                orderName,
                status: paymentData.status || 'DONE',
                amount,
                currency: isUSD ? 'USD' : 'KRW',
                method: paymentData.method || null,
                cardNumber: paymentData.card?.number || null,
                cardType: paymentData.card?.cardType || null,
                receiptUrl: paymentData.receipt?.url || null,
                type: 'initial',
                requestedAt: paymentData.requestedAt || null,
                approvedAt: paymentData.approvedAt || null,
                canceledAt: null,
                cancelReason: null,
                cancelAmount: null,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
            });
            } catch (orderErr) {
                console.error(`[Toss] 🚨 결제됨·주문 기록 실패 orderId=${orderId} paymentKey=${paymentData.paymentKey || '-'} uid=${customerKey}:`, orderErr.message);
            }
        }

        // 4단계: Firestore 유저 업데이트 — tier/months는 PLAN_CONFIG 도출값만 사용
        const resolvedMonths = plan.months;

        let baseDate = new Date();
        if (adminDb) {
            const userDoc = await adminDb.collection('users').doc(customerKey).get();
            const userData = userDoc.exists ? userDoc.data() : {};
            const existingTier = userData.tier;
            const existingExpiry = userData.subscriptionExpiresAt;
            // 동일 tier 내 재결제: 잔여기간 합산 / 다른 tier로 업그레이드: 즉시 리셋
            if (existingExpiry && existingTier === plan.tier) {
                const existingDate = existingExpiry.toDate ? existingExpiry.toDate() : new Date(existingExpiry);
                if (existingDate > baseDate) baseDate = existingDate;
            }
        }
        const expiresAt = new Date(baseDate);
        expiresAt.setMonth(expiresAt.getMonth() + resolvedMonths);

        if (adminDb) {
            const updateData = {
                tier: plan.tier,
                planId: resolvedPlanId,
                subscriptionMonths: resolvedMonths,
                subscriptionCurrency: isUSD ? 'USD' : 'KRW',
                tossBillingKey: billingKey,
                tossCustomerKey: customerKey,
                tossOrderId: orderId,
                tierSource: 'toss',
                autoRenew: true,
                tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                subscriptionStartedAt: admin.firestore.FieldValue.serverTimestamp(),
                subscriptionExpiresAt: admin.firestore.Timestamp.fromDate(expiresAt),
                hasEverSubscribed: true,
                lifecycleStage: 'subscriber',
            };
            await adminDb.collection('users').doc(customerKey).update(updateData);
            console.log(`[Toss] billing confirmed: ${customerKey} → ${resolvedPlanId} (${resolvedMonths}mo, expires ${expiresAt.toISOString().slice(0,10)})`);
        }

        // Toss 결제 유저의 tier는 Firestore(tierSource:'toss')로 관리
        // RevenueCat 프로모션 부여 불필요 (앱은 onSnapshot으로 Firestore tier를 직접 감지)

        res.json({ success: true, orderId });
    } catch (err) {
        const detail = err.response?.data;
        console.error('[Toss] confirm-billing error:', detail || err.message);
        res.status(500).json({ error: detail?.message || err.message });
    }
});

// ── 구독 취소 (Toss + PayPal 통합) ──────────────────────────────────────────
router.post('/api/cancel-subscription', requireAuth, async (req, res) => {
    // 2026-06-11 보안(IDOR fix): 취소 대상은 항상 인증된 본인 — body userId는 무시.
    // (정상 클라는 본인 uid를 보내므로 하위호환 영향 없음)
    const userId = req.uid;

    try {
        if (!adminDb) return res.status(500).json({ error: 'Firestore not initialized' });

        const userDoc = await adminDb.collection('users').doc(userId).get();
        const userData = userDoc.exists ? userDoc.data() : {};

        // PayPal 구독 취소
        if (userData.tierSource === 'paypal' && userData.paypalSubscriptionId) {
            const PAYPAL_API = process.env.PAYPAL_MODE === 'live'
                ? 'https://api-m.paypal.com'
                : 'https://api-m.sandbox.paypal.com';
            const tokenRes = await axios.post(`${PAYPAL_API}/v1/oauth2/token`, 'grant_type=client_credentials', {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                auth: { username: process.env.VITE_PAYPAL_CLIENT_ID, password: process.env.PAYPAL_SECRET },
            });
            const ppHeaders = { Authorization: `Bearer ${tokenRes.data.access_token}`, 'Content-Type': 'application/json' };
            try {
                await axios.post(
                    `${PAYPAL_API}/v1/billing/subscriptions/${userData.paypalSubscriptionId}/cancel`,
                    { reason: 'User requested cancellation' },
                    { headers: ppHeaders }
                );
                console.log(`[PayPal] subscription cancelled: ${userId} (${userData.paypalSubscriptionId})`);
            } catch (ppErr) {
                // [2026-12-19] PayPal 에서는 해지됐는데 아래 Firestore 반영만 실패했던 경우, 다시 누르면
                //   PayPal 이 "이미 해지된 구독"이라며 거절해 영영 실패로 보였다. 실제 상태를 확인해
                //   이미 끝난 구독이면 성공으로 보고 Firestore 반영을 이어 간다.
                let alreadyEnded = false;
                try {
                    const cur = await axios.get(`${PAYPAL_API}/v1/billing/subscriptions/${userData.paypalSubscriptionId}`, { headers: ppHeaders });
                    alreadyEnded = ['CANCELLED', 'EXPIRED'].includes(cur.data?.status);
                } catch (_) { /* 확인 실패 — 아래에서 원래 오류로 처리 */ }
                if (!alreadyEnded) throw ppErr;
                console.log(`[PayPal] subscription already ended at PayPal: ${userId} (${userData.paypalSubscriptionId})`);
            }
        }

        // Firestore 업데이트 (Toss/PayPal 공통)
        await adminDb.collection('users').doc(userId).update({
            autoRenew: false,
            autoRenewPausedAt: admin.firestore.FieldValue.serverTimestamp(),
            autoRenewPauseCount: admin.firestore.FieldValue.increment(1),
            tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
        console.log(`[Cancel] auto-renew disabled: ${userId} (tierSource: ${userData.tierSource || 'toss'})`);

        res.json({ success: true });
    } catch (err) {
        console.error('[Cancel] cancel-subscription error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── RevenueCat 구독 상태 확인 (웹/앱 공용) ──────────────────────────────────
// 웹에서 RevenueCat 구독 유저의 만기/갱신 상태를 서버 경유로 확인
router.post('/api/check-subscription', requireAuth, async (req, res) => {
    const uid = req.uid;
    if (!REVENUECAT_SECRET_KEY) return res.status(500).json({ error: 'RevenueCat not configured' });

    try {
        const rcRes = await axios.get(
            `${REVENUECAT_API}/subscribers/${uid}`,
            { headers: { Authorization: `Bearer ${REVENUECAT_SECRET_KEY}`, 'Content-Type': 'application/json' } }
        );
        const subscriber = rcRes.data?.subscriber;
        const entitlements = subscriber?.entitlements || {};

        let tier = null;
        let expiresDate = null;
        let willRenew = false;
        let productId = null;

        const proEnt = entitlements['Pro'];
        const premiumEnt = entitlements['Premium'];
        const active = premiumEnt || proEnt;

        if (active) {
            const expires = new Date(active.expires_date);
            if (expires > new Date()) {
                tier = premiumEnt ? 'premium' : 'pro';
                expiresDate = active.expires_date;
                willRenew = active.unsubscribe_detected_at == null;
                productId = active.product_identifier;
            }
        }

        // Firestore 동기화
        if (adminDb) {
            const updateData = { tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp() };
            if (tier) {
                updateData.tier = tier;
                updateData.tierSource = 'revenuecat';
                if (expiresDate) updateData.subscriptionExpiresAt = admin.firestore.Timestamp.fromDate(new Date(expiresDate));
                if (productId) {
                    updateData.planId = productId;
                    updateData.subscriptionMonths = productId.includes('_3') ? 3 : 1;
                }
                updateData.autoRenew = willRenew;
            } else {
                // 활성 구독 없음 → Firestore가 pro/premium이면 다운그레이드
                const userDoc = await adminDb.collection('users').doc(uid).get();
                const userData = userDoc.exists ? userDoc.data() : {};
                if ((userData.tier === 'pro' || userData.tier === 'premium') && userData.tierSource === 'revenuecat') {
                    // Firestore subscriptionExpiresAt이 아직 유효하면 RC promo 미반영/일시 miss일 수 있으므로 다운그레이드 보류
                    // 실제 만기는 클라이언트 '구독 만료 체크' useEffect 또는 RC EXPIRATION webhook이 처리
                    const expiresRaw = userData.subscriptionExpiresAt;
                    const expiresAt = expiresRaw?.toDate?.()
                        ?? (expiresRaw ? new Date(expiresRaw) : null);
                    if (expiresAt && new Date() < expiresAt) {
                        console.log(`[CheckSubscription] ${uid}: no RC entitlement but Firestore expiry valid (${expiresAt.toISOString()}) — skip downgrade`);
                    } else {
                        updateData.tier = 'trial';
                        updateData.autoRenew = false;
                    }
                }
            }
            await adminDb.collection('users').doc(uid).update(updateData);
        }

        res.json({ success: true, tier, expiresDate, willRenew, productId });
    } catch (err) {
        // 404 = RevenueCat에 구독자 없음 → 정상 (구독한 적 없음)
        if (err.response?.status === 404) {
            return res.json({ success: true, tier: null, expiresDate: null });
        }
        console.error('[CheckSubscription] error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── Cron: 자동 갱신 ─────────────────────────────────────────────────────────
// [2026-12-19 개편] 예전에는 "결제 요청 ~ 주문 기록 ~ 만기 연장"이 한 try 안에 있어서,
//   ① 결제는 성공했는데 기록 단계에서 실패한 경우
//   ② Toss 일시 장애·시간 초과·우리 쪽 키 설정 오류
// 까지 모두 "카드 거절"로 취급해 빌링키를 폐기하고 무료로 내렸다(돈은 받고 등급은 내리는 사고가 가능).
// 지금은 셋을 나눈다.
//   · 카드 거절처럼 Toss 가 명시적으로 거절한 경우에만 빌링키 폐기 + 강등(기존 동작).
//   · 그 밖의 오류는 구독을 건드리지 않고 다음 회차에 다시 시도한다(deferred).
//   · 결제 성공 뒤 기록 실패는 구독을 건드리지 않고 크게 기록만 남긴다. 다음 회차가 이어 받는다.
// 같은 기간을 두 번 청구하지 않도록 주문 번호를 "사용자 + 만기일"로 고정하고(다시 시도해도 같은 번호),
// 청구 전에 우리 주문 기록과 Toss 조회로 "이 번호로 이미 결제됐는지"를 먼저 본다.
const TOSS_API = 'https://api.tosspayments.com/v1';

// 결제 거절이 아니라 "우리 쪽 문제 또는 일시 장애"로 보는 Toss 오류 코드
const TOSS_NOT_A_DECLINE = new Set([
    'UNAUTHORIZED_KEY', 'INVALID_API_KEY', 'INCORRECT_BASIC_AUTH_FORMAT', 'FORBIDDEN_REQUEST',
    'FORBIDDEN_CONSECUTIVE_REQUEST', 'INVALID_REQUEST', 'BELOW_MINIMUM_AMOUNT',
    'DUPLICATED_ORDER_ID', 'ALREADY_PROCESSED_PAYMENT',
    'PROVIDER_ERROR', 'FAILED_INTERNAL_SYSTEM_PROCESSING', 'FAILED_PAYMENT_INTERNAL_SYSTEM_PROCESSING',
    'FAILED_CARD_COMPANY_RESPONSE', 'FAILED_DB_PROCESSING', 'UNKNOWN_PAYMENT_ERROR', 'COMMON_ERROR',
]);
// Toss 가 오류 코드와 함께 4xx 로 명시적으로 거절했고, 위 목록(우리 쪽·일시 장애)이 아닐 때만 true.
function isDefinitiveDecline(err) {
    const status = err?.response?.status;
    const code = err?.response?.data?.code;
    if (!status || !code) return false;                       // 응답이 없거나(네트워크·시간 초과) Toss 오류 본문이 아님
    if (status >= 500 || status === 401 || status === 429) return false;
    if (TOSS_NOT_A_DECLINE.has(code)) return false;
    return status >= 400;
}
// 이 주문 번호로 이미 결제된 것이 있는지 Toss 에 묻는다.
//   { payment } = 있음 / {} = 없음(4xx 응답) / { unknown:true } = 알 수 없음(응답 없음·5xx) → 이번 회차는 청구하지 않는다
async function findTossPaymentByOrderId(orderId) {
    try {
        const r = await axios.get(`${TOSS_API}/payments/orders/${encodeURIComponent(orderId)}`, {
            headers: { Authorization: TOSS_AUTH_HEADER() }, timeout: 15000,
        });
        return { payment: r.data };
    } catch (e) {
        const status = e?.response?.status;
        if (status && status >= 400 && status < 500) return {};
        return { unknown: true, reason: status || e?.message };
    }
}
const yyyymmdd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');

router.post('/api/cron/renew-subscriptions', requireCronAuth, async (req, res) => {
    if (!adminDb) return res.status(500).json({ error: 'Firestore not initialized' });

    // ⚠ 위 PLAN_CONFIG(첫 결제)와 같은 값을 유지할 것 — 갱신만 옛 가격으로 남으면 발견이 늦다.
    const AMOUNTS = {
        pro_1: 9000, pro_3: 22000,
        premium_1: 16990, premium_3: 35000,
    };
    const ORDER_NAMES = {
        pro_1: 'PronunFit Pro 1개월', pro_3: 'PronunFit Pro 3개월',
        premium_1: 'PronunFit Premium 1개월', premium_3: 'PronunFit Premium 3개월',
    };

    try {
        const now = admin.firestore.Timestamp.now();
        const snapshot = await adminDb.collection('users')
            .where('autoRenew', '==', true)
            .where('subscriptionExpiresAt', '<=', now)
            .get();

        let renewed = 0, failed = 0, deferred = 0, skipped = 0, needsAttention = 0;
        for (const doc of snapshot.docs) {
            const data = doc.data();
            const { tossBillingKey, tossCustomerKey, planId, subscriptionMonths, tierSource } = data;
            // RevenueCat·PayPal 구독은 Toss cron 에서 갱신하지 않는다.
            //   (PayPal 로 갈아탄 사용자에게 옛 Toss 빌링키가 남아 있어도 여기서 청구하면 이중 결제가 된다.)
            if (tierSource === 'revenuecat' || tierSource === 'paypal') {
                console.log(`[Cron] SKIP ${doc.id} — ${tierSource} subscription`);
                skipped++;
                continue;
            }
            if (!tossBillingKey || !planId) {
                failed++;
                continue;
            }

            const amount = AMOUNTS[planId];
            if (!amount) { failed++; continue; }

            const expiryRaw = data.subscriptionExpiresAt;
            const currentExpiry = expiryRaw?.toDate ? expiryRaw.toDate() : new Date(expiryRaw);
            if (Number.isNaN(currentExpiry.getTime())) { failed++; continue; }

            const months = subscriptionMonths || (planId.endsWith('_3') ? 3 : 1);
            // 주문 번호 = 사용자 + 이번에 끝난 만기일. 같은 기간은 몇 번을 다시 돌아도 같은 번호다.
            const orderId = `renew_${String(doc.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48)}_${yyyymmdd(currentExpiry)}`;
            const orderName = ORDER_NAMES[planId] || `PronunFit ${planId}`;
            const orderRef = adminDb.collection('orders').doc(orderId);
            const userRef = adminDb.collection('users').doc(doc.id);

            try {
                // ① 이 기간 결제가 이미 됐는지 — 우리 주문 기록 → Toss 조회 순
                let payment = null;
                let traceId = null;
                let orderAlreadySaved = false;
                const orderSnap = await orderRef.get();
                if (orderSnap.exists) {
                    const o = orderSnap.data() || {};
                    if (o.userId === doc.id && o.status === 'DONE') {
                        payment = { status: 'DONE', paymentKey: o.paymentKey || null };
                        orderAlreadySaved = true;
                        console.warn(`[Cron] RECOVER ${doc.id} — 주문 기록은 있는데 만기 연장이 안 돼 있었음 (${orderId})`);
                    } else {
                        console.warn(`[Cron] SKIP ${doc.id} — 이 기간 주문이 이미 있음 status=${o.status} (${orderId}), 다시 청구하지 않음`);
                        skipped++;
                        continue;
                    }
                }
                if (!payment) {
                    const look = await findTossPaymentByOrderId(orderId);
                    if (look.unknown) {
                        console.warn(`[Cron] DEFER ${doc.id} — Toss 조회 불가(${look.reason}), 이번 회차는 청구하지 않음`);
                        deferred++;
                        continue;
                    }
                    if (look.payment) {
                        if (look.payment.status === 'DONE') {
                            payment = look.payment;
                            console.warn(`[Cron] RECOVER ${doc.id} — Toss 에 이미 결제된 건이 있음 (${orderId})`);
                        } else {
                            console.warn(`[Cron] SKIP ${doc.id} — Toss 에 같은 주문이 있음 status=${look.payment.status} (${orderId}), 다시 청구하지 않음`);
                            skipped++;
                            continue;
                        }
                    }
                }

                // ② 청구
                if (!payment) {
                    try {
                        const renewRes = await axios.post(
                            `${TOSS_API}/billing/${tossBillingKey}`,
                            {
                                customerKey: tossCustomerKey || doc.id,
                                amount,
                                orderId,
                                orderName,
                            },
                            { headers: { Authorization: TOSS_AUTH_HEADER(), 'Idempotency-Key': orderId }, timeout: 30000 }
                        );
                        payment = renewRes.data || {};
                        traceId = renewRes.headers?.['x-tosspayments-trace-id'] || null;
                    } catch (chargeErr) {
                        const why = chargeErr.response?.data?.code || chargeErr.response?.data?.message || chargeErr.message;
                        if (!isDefinitiveDecline(chargeErr)) {
                            // 일시 장애·시간 초과·우리 쪽 설정 문제 — 구독을 건드리지 않고 다음 회차에 다시 시도
                            console.warn(`[Cron] DEFER ${doc.id} — 청구 실패(거절 아님): ${why}`);
                            deferred++;
                            continue;
                        }
                        // 카드 거절 등 Toss 의 명시적 거절 — 기존 동작: 빌링키 폐기 + 무료로 전환
                        console.error(`[Cron] charge declined for ${doc.id}: ${why}`);
                        try {
                            await axios.post(
                                `${TOSS_API}/billing/authorizations/revoke`,
                                { billingKey: tossBillingKey },
                                { headers: { Authorization: TOSS_AUTH_HEADER() }, timeout: 15000 }
                            );
                        } catch (_) { /* noop */ }
                        try {
                            await userRef.update({
                                tier: 'trial',
                                autoRenew: false,
                                planId: null,
                                subscriptionMonths: null,
                                tossBillingKey: null,
                                tossCustomerKey: null,
                                subscriptionExpiresAt: null,
                                tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                            });
                        } catch (downErr) {
                            console.error(`[Cron] downgrade write failed for ${doc.id}:`, downErr.message);
                        }
                        failed++;
                        continue;
                    }
                }

                // ③ 기록 — 여기서 실패해도 구독을 건드리지 않는다(돈은 이미 받았다). 다음 회차가 ①에서 이어 받는다.
                try {
                    if (!orderAlreadySaved) {
                        await orderRef.set({
                            orderId,
                            paymentKey: payment.paymentKey || null,
                            traceId,
                            userId: doc.id,
                            planId,
                            orderName,
                            status: payment.status || 'DONE',
                            amount,
                            currency: 'KRW',
                            method: payment.method || null,
                            cardNumber: payment.card?.number || null,
                            cardType: payment.card?.cardType || null,
                            receiptUrl: payment.receipt?.url || null,
                            type: 'renewal',
                            requestedAt: payment.requestedAt || null,
                            approvedAt: payment.approvedAt || null,
                            canceledAt: null,
                            cancelReason: null,
                            cancelAmount: null,
                            createdAt: admin.firestore.FieldValue.serverTimestamp(),
                        });
                    }

                    const newExpiry = new Date(currentExpiry);
                    newExpiry.setMonth(newExpiry.getMonth() + months);

                    await userRef.update({
                        subscriptionExpiresAt: admin.firestore.Timestamp.fromDate(newExpiry),
                        tossOrderId: orderId,
                        lastRenewedAt: admin.firestore.FieldValue.serverTimestamp(),
                    });
                    console.log(`[Cron] renewed: ${doc.id} → ${planId} (expires ${newExpiry.toISOString().slice(0,10)})`);
                    renewed++;
                } catch (bookErr) {
                    console.error(`[Cron] 🚨 결제됨·기록 실패 ${doc.id} orderId=${orderId} paymentKey=${payment.paymentKey || '-'}: ${bookErr.message} — 구독은 그대로 둠, 다음 회차에 이어 받음`);
                    needsAttention++;
                }
            } catch (userErr) {
                // 한 사용자의 예기치 못한 오류가 나머지 사용자의 갱신을 막지 않게 한다
                console.error(`[Cron] unexpected error for ${doc.id}:`, userErr.message);
                deferred++;
            }
        }

        console.log(`[Cron] renew-subscriptions done: ${renewed} renewed, ${failed} failed, ${deferred} deferred, ${skipped} skipped, ${needsAttention} needsAttention`);
        res.json({ success: true, renewed, failed, deferred, skipped, needsAttention, total: snapshot.size });
    } catch (err) {
        console.error('[Cron] renew-subscriptions error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;
