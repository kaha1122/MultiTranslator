const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const { admin, adminDb } = require('../config/firebase');
const { requireAuth } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');
const { sendSubscriptionPush } = require('../utils/sendPush');
const { grantBonusPoints } = require('../utils/bonusPoints');
const { handleTossPointsWebhook } = require('./pointsWeb');

// 2026-06-11 fail-closed: 웹훅/외부 비밀이 미설정이면 prod에서 조용히 무방비가 되던
// 설계 반전 — 비밀 없으면 503 거부. 로컬 개발은 ALLOW_INSECURE_WEBHOOKS=1 로만 우회.
const ALLOW_INSECURE = process.env.ALLOW_INSECURE_WEBHOOKS === '1';

const router = express.Router();

// 2026-06-07: 인앱 포인트 상품 (소비성) — 구매 시 적립
// 2026-06-16: 지급량 200 → 500 상향 (대부분 포인트 차감이 무과금이라 가치 상향). 스토어 SKU
//   식별자(pronunfit_points_200)는 App Store/Play 등록값이라 그대로 유지(재심사 회피) — 같은 가격에 +500 지급.
// 2026-06-23: 500 → 1000 상향 (광고 1회 20pt → 10회 200pt/2일로 무료 충전 가능해 $1 500pt가 비싸다는 판단). SKU 식별자 그대로 유지(재심사 회피) — 같은 가격에 +1000 지급.
const POINTS_PRODUCT_ID = 'pronunfit_points_200';
const POINTS_AMOUNT = 1000;

const TOSS_SECRET_KEY = process.env.TOSS_SECRET_KEY;
const TOSS_WEBHOOK_SECRET = process.env.TOSS_WEBHOOK_SECRET;
const TOSS_AUTH_HEADER = () => 'Basic ' + Buffer.from(`${TOSS_SECRET_KEY}:`).toString('base64');

// RevenueCat Webhook Authorization 헤더 검증
const REVENUECAT_WEBHOOK_AUTH = process.env.REVENUECAT_WEBHOOK_AUTH;
// RevenueCat 조회(REST) — 포인트 구매 확정 때 "이 uid 가 정말 샀는지" 확인용. subscription.js 와 같은 키.
const REVENUECAT_SECRET_KEY = process.env.REVENUECAT_SECRET_KEY;
const REVENUECAT_API = 'https://api.revenuecat.com/v1';

const verifyWebhook = (req, res, next) => {
    if (!REVENUECAT_WEBHOOK_AUTH) {
        if (ALLOW_INSECURE) {
            console.warn('[Webhook] REVENUECAT_WEBHOOK_AUTH not set — skipping auth (ALLOW_INSECURE_WEBHOOKS)');
            return next();
        }
        // fail-closed: 비밀 미설정 = 거부. 가짜 INITIAL_PURCHASE로 tier/포인트 자가 부여 차단.
        console.error('[Webhook] REVENUECAT_WEBHOOK_AUTH not set — rejecting webhook (fail-closed)');
        return res.status(503).json({ error: 'Webhook auth not configured' });
    }
    const authHeader = req.headers['authorization'] || '';
    // RevenueCat이 "Bearer xxx" 또는 "xxx" 형식으로 보낼 수 있으므로 둘 다 허용
    const token = authHeader.replace(/^Bearer\s+/i, '');
    if (token !== REVENUECAT_WEBHOOK_AUTH) {
        console.warn('[Webhook] Unauthorized:', authHeader?.slice(0, 20));
        return res.status(401).json({ error: 'Unauthorized' });
    }
    next();
};

// ── RevenueCat Webhook ──────────────────────────────────────────────────────
// https://www.revenuecat.com/docs/integrations/webhooks
router.post('/api/revenuecat-webhook', verifyWebhook, async (req, res) => {
    if (!adminDb) return res.status(500).json({ error: 'Firestore not initialized' });

    try {
        const event = req.body;
        const eventType = event?.event?.type;
        const appUserId = event?.event?.app_user_id;

        if (!eventType || !appUserId) {
            return res.status(400).json({ error: 'Missing event type or app_user_id' });
        }

        // ── 인앱 포인트 구매 (소비성) — sandbox 가드보다 먼저 처리 ──────────────
        //   포인트는 trial용 저가치 통화라 sandbox/production 모두 적립 허용(TestFlight 검증 위해).
        //   멱등성: pointPurchases/{transactionId} .create()가 중복 webhook 재전송을 원자적으로 차단.
        //   tier 무관 항상 적립(grantBonusPoints가 pointPurchase는 Pro skip 예외 처리).
        if (eventType === 'NON_RENEWING_PURCHASE' && (event?.event?.product_id || '') === POINTS_PRODUCT_ID) {
            const txId = String(event?.event?.transaction_id || event?.event?.id || `${appUserId}-${event?.event?.purchased_at_ms || ''}`);
            // [2026-06-18 근본수정] webhook 의 app_user_id 는 신뢰하지 않는다.
            //   RC 가 Apple 영수증을 "최초 소유 app_user_id"(옛 익명 uid)에 고정해, 재설치·익명 churn·
            //   마이그레이션 시 결제가 엉뚱한 계정(GzSB…)에 귀속되던 3회 반복 사고의 근본 원인.
            //   포인트 적립은 클라가 인증된 Firebase ID 토큰으로 호출하는 /api/confirm-point-purchase 가
            //   "결제를 누른 그 순간 로그인된 검증 uid" 로 수행한다(아래 라우트). 여기서는 직접 적립 금지 —
            //   미claim 영수증 가시성만 기록(클라 confirm 유실 시 관리자 reconciliation 용).
            const purchaseRef = adminDb.collection('pointPurchases').doc(txId);
            try {
                await purchaseRef.create({
                    rcAppUserId: appUserId,        // 신뢰 불가값 — 적립 근거 아님, 추적용
                    status: 'webhook_seen',
                    productId: POINTS_PRODUCT_ID,
                    amount: POINTS_AMOUNT,
                    environment: event?.event?.environment || 'unknown',
                    createdAt: admin.firestore.FieldValue.serverTimestamp(),
                });
                console.log(`[Webhook] point purchase recorded, awaiting client claim tx=${txId} rcUid=${appUserId}`);
            } catch (dupErr) {
                // 이미 클라가 적립(status=granted)했거나 중복 webhook → 멱등 skip (적립 안 함)
                console.log(`[Webhook] point purchase already recorded/claimed tx=${txId}`);
            }
            return res.status(200).json({ success: true, recorded: true });
        }

        // ⚠ Sandbox 이벤트 차단 — TestFlight / Apple 리뷰어 / 베타 테스터의 sandbox 결제가
        //   production Firestore에 tier=pro로 부정 승격되던 결함 (2026-05-06 사고).
        //   environment: "SANDBOX" | "PRODUCTION" — RevenueCat이 webhook payload에 명시.
        const environment = event?.event?.environment;
        if (environment === 'SANDBOX') {
            console.log(`[Webhook] SKIP sandbox ${eventType} for ${appUserId}`);
            return res.status(200).json({ skipped: 'sandbox', eventType });
        }

        console.log(`[Webhook] ${eventType} for ${appUserId} (env: ${environment || 'unknown'})`);

        // entitlement에서 tier 결정
        const entitlements = event?.event?.entitlement_ids || [];
        let tier = null;
        if (entitlements.includes('Premium')) tier = 'premium';
        else if (entitlements.includes('Pro')) tier = 'pro';

        const productId = event?.event?.product_id || '';
        const months = productId.includes('_3') ? 3 : 1;

        switch (eventType) {
            // ── 구독 시작 / 갱신 ──
            case 'INITIAL_PURCHASE':
            case 'RENEWAL':
            case 'PRODUCT_CHANGE':
            case 'UNCANCELLATION': {
                if (!tier) break;

                // 이중 결제 방지: Toss 활성 구독이 있으면 RevenueCat으로 덮어쓰지 않음
                const rcUserDoc = await adminDb.collection('users').doc(appUserId).get();
                const rcUserData = rcUserDoc.exists ? rcUserDoc.data() : {};
                if (rcUserData.tierSource === 'toss' && rcUserData.autoRenew === true) {
                    const tossExpires = rcUserData.subscriptionExpiresAt?.toDate ? rcUserData.subscriptionExpiresAt.toDate() : null;
                    if (tossExpires && tossExpires > new Date()) {
                        console.log(`[Webhook] SKIP ${appUserId} — active Toss subscription (expires ${tossExpires.toISOString().slice(0,10)})`);
                        break;
                    }
                }

                const expiresAt = event?.event?.expiration_at_ms;
                const purchasedAt = event?.event?.purchased_at_ms;
                const updateData = {
                    tier,
                    planId: productId,
                    subscriptionMonths: months,
                    autoRenew: true,
                    tierSource: 'revenuecat',
                    tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                    hasEverSubscribed: true,
                    lifecycleStage: 'subscriber',
                };
                if (purchasedAt) {
                    updateData.subscriptionStartedAt = admin.firestore.Timestamp.fromMillis(purchasedAt);
                }
                if (expiresAt) {
                    updateData.subscriptionExpiresAt = admin.firestore.Timestamp.fromMillis(expiresAt);
                }
                await adminDb.collection('users').doc(appUserId).update(updateData);
                console.log(`[Webhook] ${appUserId} → ${tier} (${eventType})`);
                // Push: RENEWAL만 알림 (INITIAL_PURCHASE는 앱 내 성공 팝업으로 충분)
                if (eventType === 'RENEWAL') {
                    sendSubscriptionPush(appUserId, 'renewal').catch(() => {});
                }
                break;
            }

            // ── 자동 갱신 취소 (만료일까지 서비스 유지) ──
            case 'CANCELLATION': {
                await adminDb.collection('users').doc(appUserId).update({
                    autoRenew: false,
                    tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
                console.log(`[Webhook] ${appUserId} → autoRenew off (CANCELLATION)`);
                sendSubscriptionPush(appUserId, 'cancellation').catch(() => {});
                break;
            }

            // ── 구독 만료 / 환불 ──
            case 'EXPIRATION':
            case 'BILLING_ISSUE': {
                // subscriptionExpiresAt, subscriptionMonths, subscriptionStartedAt는 이력 보존을 위해 유지
                await adminDb.collection('users').doc(appUserId).update({
                    tier: 'trial',
                    autoRenew: false,
                    planId: null,
                    tierSource: null,
                    tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
                console.log(`[Webhook] ${appUserId} → trial (${eventType})`);
                sendSubscriptionPush(appUserId, eventType === 'BILLING_ISSUE' ? 'billingIssue' : 'expiration').catch(() => {});
                break;
            }

            // ── 기타 무시 이벤트 ──
            //   NON_RENEWING_PURCHASE는 포인트 상품이면 위에서 이미 처리·return됨.
            //   여기 도달 = 포인트 외 소비성(현재 없음) → 무시.
            case 'NON_RENEWING_PURCHASE':
            case 'SUBSCRIBER_ALIAS':
                break;

            default:
                console.log(`[Webhook] Unhandled event: ${eventType}`);
        }

        // RevenueCat은 200 응답을 기대
        res.status(200).json({ success: true });
    } catch (err) {
        console.error('[Webhook] Error:', err.message);
        // 5xx 반환 시 RevenueCat이 재시도하므로 200 반환
        res.status(200).json({ success: false, error: err.message });
    }
});

// ── TossPayments Webhook ─────────────────────────────────────────────────────
// https://docs.tosspayments.com/guides/webhook
// 토스페이먼츠 대시보드 → 개발정보 → Webhook URL에 등록:
//   https://<server-domain>/api/toss-webhook

const verifyTossWebhook = (req, res, next) => {
    if (!TOSS_WEBHOOK_SECRET) {
        if (ALLOW_INSECURE) {
            console.warn('[TossWebhook] TOSS_WEBHOOK_SECRET not set — skipping signature verification (ALLOW_INSECURE_WEBHOOKS)');
            return next();
        }
        console.error('[TossWebhook] TOSS_WEBHOOK_SECRET not set — rejecting webhook (fail-closed)');
        return res.status(503).json({ error: 'Webhook auth not configured' });
    }
    // 토스 서명 검증: HMAC-SHA256(시크릿, timestamp + body)
    const timestamp = req.headers['toss-timestamp'];
    const signature = req.headers['toss-signature'];
    if (!timestamp || !signature) {
        console.warn('[TossWebhook] Missing signature headers');
        return res.status(401).json({ error: 'Missing signature' });
    }
    const payload = `${timestamp}${JSON.stringify(req.body)}`;
    const expected = crypto.createHmac('sha256', TOSS_WEBHOOK_SECRET).update(payload).digest('base64');
    if (signature !== expected) {
        console.warn('[TossWebhook] Signature mismatch');
        return res.status(401).json({ error: 'Invalid signature' });
    }
    next();
};

router.post('/api/toss-webhook', verifyTossWebhook, async (req, res) => {
    if (!adminDb) return res.status(500).json({ error: 'Firestore not initialized' });

    try {
        const { eventType, data } = req.body;
        console.log(`[TossWebhook] ${eventType}`, JSON.stringify(data).slice(0, 300));

        if (!eventType || !data) {
            return res.status(400).json({ error: 'Missing eventType or data' });
        }

        switch (eventType) {
            // ── 결제 상태 변경 (승인/취소/환불 등) ──
            case 'PAYMENT_STATUS_CHANGED': {
                const { status, customerKey, orderId, cancels, totalAmount } = data;
                console.log(`[TossWebhook] PAYMENT status=${status}, orderId=${orderId}, customerKey=${customerKey}`);

                // 웹 포인트 일회성 주문(pfpt_) — 아래 구독 로직(무료 강등·빌링키 폐기)을 타면 안 된다(2026-09-28).
                //   포인트 환불 하나로 유료 구독자가 강등되는 사고를 막기 위해 가장 먼저 분기한다.
                if (typeof orderId === 'string' && orderId.startsWith('pfpt_')) {
                    await handleTossPointsWebhook(data);
                    break;
                }

                // customerKey 또는 orderId로 유저 조회
                let userRef, userDoc;
                if (customerKey) {
                    userRef = adminDb.collection('users').doc(customerKey);
                    userDoc = await userRef.get();
                }
                // customerKey로 못 찾으면 orderId로 검색
                if (!userDoc?.exists && orderId) {
                    const snap = await adminDb.collection('users')
                        .where('tossOrderId', '==', orderId).limit(1).get();
                    if (!snap.empty) {
                        userDoc = snap.docs[0];
                        userRef = userDoc.ref;
                        console.log(`[TossWebhook] Found user by orderId: ${userDoc.id}`);
                    }
                }
                if (!userRef || !userDoc?.exists) {
                    console.warn(`[TossWebhook] User not found: customerKey=${customerKey}, orderId=${orderId}`);
                    break;
                }

                if (status === 'CANCELED') {
                    // 전액 환불 → trial 다운그레이드 + 빌링키 폐기
                    const cancelReason = cancels?.[cancels.length - 1]?.cancelReason || 'Unknown';
                    const cancelAmount = cancels?.[cancels.length - 1]?.cancelAmount || 0;

                    await userRef.update({
                        tier: 'trial',
                        autoRenew: false,
                        planId: null,
                        subscriptionMonths: null,
                        subscriptionExpiresAt: null,
                        tierSource: null,
                        tossBillingKey: null,
                        tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                        lastCancelReason: cancelReason,
                        lastCanceledAt: admin.firestore.FieldValue.serverTimestamp(),
                    });

                    // orders 컬렉션 업데이트
                    if (orderId) {
                        const orderRef = adminDb.collection('orders').doc(orderId);
                        const orderDoc = await orderRef.get();
                        if (orderDoc.exists) {
                            await orderRef.update({
                                status: 'CANCELED',
                                canceledAt: admin.firestore.FieldValue.serverTimestamp(),
                                cancelReason,
                                cancelAmount,
                            });
                        }
                    }

                    // 빌링키 폐기
                    const userData = userDoc.data();
                    if (userData.tossBillingKey) {
                        try {
                            await axios.post(
                                'https://api.tosspayments.com/v1/billing/authorizations/revoke',
                                { billingKey: userData.tossBillingKey },
                                { headers: { Authorization: TOSS_AUTH_HEADER() } }
                            );
                        } catch (revokeErr) {
                            console.error('[TossWebhook] Billing key revoke failed:', revokeErr.message);
                        }
                    }
                    console.log(`[TossWebhook] ${customerKey} → trial (FULL REFUND: ${cancelAmount}, reason: ${cancelReason})`);
                    sendSubscriptionPush(userDoc.id, 'expiration').catch(() => {});

                } else if (status === 'PARTIAL_CANCELED') {
                    // 부분 환불 → tier 유지, 로그만 기록
                    const cancelReason = cancels?.[cancels.length - 1]?.cancelReason || 'Unknown';
                    const cancelAmount = cancels?.[cancels.length - 1]?.cancelAmount || 0;
                    await userRef.update({
                        lastCancelReason: `부분환불: ${cancelAmount} - ${cancelReason}`,
                        lastCanceledAt: admin.firestore.FieldValue.serverTimestamp(),
                    });

                    // orders 컬렉션 업데이트
                    if (orderId) {
                        const orderRef = adminDb.collection('orders').doc(orderId);
                        const orderDoc = await orderRef.get();
                        if (orderDoc.exists) {
                            await orderRef.update({
                                status: 'PARTIAL_CANCELED',
                                canceledAt: admin.firestore.FieldValue.serverTimestamp(),
                                cancelReason,
                                cancelAmount,
                            });
                        }
                    }
                    console.log(`[TossWebhook] ${customerKey} → PARTIAL REFUND: ${cancelAmount}, tier kept`);

                } else if (status === 'DONE') {
                    // 결제 승인 → confirm-billing에서 이미 처리하므로 로그만
                    console.log(`[TossWebhook] Payment confirmed: ${customerKey}, amount=${totalAmount}`);

                } else if (status === 'ABORTED' || status === 'EXPIRED') {
                    console.log(`[TossWebhook] Payment ${status}: ${customerKey}, orderId=${orderId}`);
                }
                break;
            }

            // ── 취소 상태 변경 ──
            case 'CANCEL_STATUS_CHANGED': {
                const { cancelStatus, customerKey, orderId } = data;
                console.log(`[TossWebhook] CANCEL status=${cancelStatus}, orderId=${orderId}`);

                if (cancelStatus === 'DONE' && customerKey) {
                    // 취소 완료 확인 → PAYMENT_STATUS_CHANGED에서 이미 처리하므로 로그만
                    console.log(`[TossWebhook] Cancel confirmed for ${customerKey}`);
                }
                break;
            }

            // ── 빌링키 삭제 ──
            case 'BILLING_DELETED': {
                const bkCustomerKey = data.customerKey;
                let bkRef, bkDoc;
                if (bkCustomerKey) {
                    bkRef = adminDb.collection('users').doc(bkCustomerKey);
                    bkDoc = await bkRef.get();
                }
                if (!bkDoc?.exists && data.billingKey) {
                    const snap = await adminDb.collection('users')
                        .where('tossBillingKey', '==', data.billingKey).limit(1).get();
                    if (!snap.empty) {
                        bkDoc = snap.docs[0];
                        bkRef = bkDoc.ref;
                    }
                }
                if (!bkRef || !bkDoc?.exists) break;
                const userRef = bkRef;
                const userDoc = bkDoc;

                await userRef.update({
                    autoRenew: false,
                    tossBillingKey: null,
                    tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
                console.log(`[TossWebhook] ${userRef.id} → billingKey deleted, autoRenew off`);
                break;
            }

            default:
                console.log(`[TossWebhook] Unhandled event: ${eventType}`);
        }

        // 토스는 200 응답을 기대
        res.status(200).json({ success: true });
    } catch (err) {
        console.error('[TossWebhook] Error:', err.message);
        // 5xx 반환 시 토스가 재시도하므로 200 반환
        res.status(200).json({ success: false, error: err.message });
    }
});

// ── PayPal Webhook ─────────────────────────────────────────────────────────
// PayPal Developer Dashboard → Webhooks에 등록:
//   https://<server-domain>/api/paypal-webhook
// 이벤트: BILLING.SUBSCRIPTION.ACTIVATED, CANCELLED, EXPIRED, SUSPENDED
//         PAYMENT.SALE.COMPLETED

const PAYPAL_CLIENT_ID = process.env.VITE_PAYPAL_CLIENT_ID;
const PAYPAL_SECRET = process.env.PAYPAL_SECRET;
const PAYPAL_WEBHOOK_ID = process.env.PAYPAL_WEBHOOK_ID;
const PAYPAL_API = process.env.PAYPAL_MODE === 'live'
    ? 'https://api-m.paypal.com'
    : 'https://api-m.sandbox.paypal.com';

// 활성화 확인 때 APPROVED → ACTIVE 반영을 기다리는 횟수·간격
const PAYPAL_ACTIVATE_TRIES = Number(process.env.PAYPAL_ACTIVATE_TRIES || 3);
const PAYPAL_ACTIVATE_WAIT_MS = Number(process.env.PAYPAL_ACTIVATE_WAIT_MS || 1500);

// PayPal Plan ID → 내부 planId 매핑
const PAYPAL_PLAN_MAP = {
    [process.env.VITE_PAYPAL_PLAN_PRO_1]: { tier: 'pro', planId: 'pro_1', months: 1 },
    [process.env.VITE_PAYPAL_PLAN_PRO_3]: { tier: 'pro', planId: 'pro_3', months: 3 },
    [process.env.VITE_PAYPAL_PLAN_PREMIUM_1]: { tier: 'premium', planId: 'premium_1', months: 1 },
    [process.env.VITE_PAYPAL_PLAN_PREMIUM_3]: { tier: 'premium', planId: 'premium_3', months: 3 },
};

// PayPal OAuth2 Access Token 취득
async function getPayPalAccessToken() {
    const res = await axios.post(`${PAYPAL_API}/v1/oauth2/token`, 'grant_type=client_credentials', {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        auth: { username: PAYPAL_CLIENT_ID, password: PAYPAL_SECRET },
    });
    return res.data.access_token;
}

// PayPal Webhook 서명 검증
async function verifyPayPalWebhook(req) {
    if (!PAYPAL_WEBHOOK_ID) {
        if (ALLOW_INSECURE) return true; // 로컬 개발 한정 우회
        console.error('[PayPalWebhook] PAYPAL_WEBHOOK_ID not set — rejecting webhook (fail-closed)');
        return false;
    }
    try {
        const token = await getPayPalAccessToken();
        const res = await axios.post(`${PAYPAL_API}/v1/notifications/verify-webhook-signature`, {
            auth_algo: req.headers['paypal-auth-algo'],
            cert_url: req.headers['paypal-cert-url'],
            transmission_id: req.headers['paypal-transmission-id'],
            transmission_sig: req.headers['paypal-transmission-sig'],
            transmission_time: req.headers['paypal-transmission-time'],
            webhook_id: PAYPAL_WEBHOOK_ID,
            webhook_event: req.body,
        }, { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
        return res.data.verification_status === 'SUCCESS';
    } catch (e) {
        console.error('[PayPalWebhook] Signature verification failed:', e.message);
        return false;
    }
}

router.post('/api/paypal-webhook', async (req, res) => {
    if (!adminDb) return res.status(500).json({ error: 'Firestore not initialized' });

    try {
        // 서명 검증
        const valid = await verifyPayPalWebhook(req);
        if (!valid) {
            console.warn('[PayPalWebhook] Invalid signature — rejecting');
            return res.status(401).json({ error: 'Invalid signature' });
        }

        const event = req.body;
        const eventType = event?.event_type;
        const resource = event?.resource;

        console.log(`[PayPalWebhook] ${eventType}`, JSON.stringify(resource).slice(0, 300));

        if (!eventType || !resource) {
            return res.status(400).json({ error: 'Missing event_type or resource' });
        }

        switch (eventType) {
            // ── 구독 활성화 ──
            case 'BILLING.SUBSCRIPTION.ACTIVATED': {
                const subscriptionId = resource.id;
                const paypalPlanId = resource.plan_id;
                const customId = resource.custom_id; // 우리 앱의 Firebase UID
                if (!customId) {
                    console.warn('[PayPalWebhook] No custom_id (Firebase UID) in subscription');
                    break;
                }

                const planInfo = PAYPAL_PLAN_MAP[paypalPlanId];
                if (!planInfo) {
                    console.warn(`[PayPalWebhook] Unknown plan: ${paypalPlanId}`);
                    break;
                }

                // 이중 결제 방지: Toss/RevenueCat 활성 구독 확인
                const userDoc = await adminDb.collection('users').doc(customId).get();
                const userData = userDoc.exists ? userDoc.data() : {};
                if ((userData.tier === 'pro' || userData.tier === 'premium') &&
                    userData.tierSource !== 'paypal' && userData.autoRenew === true) {
                    const existingExpires = userData.subscriptionExpiresAt?.toDate?.();
                    if (existingExpires && existingExpires > new Date()) {
                        console.log(`[PayPalWebhook] SKIP ${customId} — active ${userData.tierSource} subscription`);
                        break;
                    }
                }

                const nextBilling = resource.billing_info?.next_billing_time;
                const updateData = {
                    tier: planInfo.tier,
                    planId: planInfo.planId,
                    subscriptionMonths: planInfo.months,
                    autoRenew: true,
                    tierSource: 'paypal',
                    paypalSubscriptionId: subscriptionId,
                    paypalPlanId,
                    subscriptionCurrency: 'USD',
                    tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                    subscriptionStartedAt: admin.firestore.FieldValue.serverTimestamp(),
                    hasEverSubscribed: true,
                    lifecycleStage: 'subscriber',
                };
                if (nextBilling) {
                    updateData.subscriptionExpiresAt = admin.firestore.Timestamp.fromDate(new Date(nextBilling));
                }
                await adminDb.collection('users').doc(customId).update(updateData);
                console.log(`[PayPalWebhook] ${customId} → ${planInfo.tier} (ACTIVATED, plan=${planInfo.planId})`);
                break;
            }

            // ── 갱신 결제 성공 ──
            case 'PAYMENT.SALE.COMPLETED': {
                const billingAgreementId = resource.billing_agreement_id;
                if (!billingAgreementId) break;

                // subscriptionId로 유저 조회
                const snap = await adminDb.collection('users')
                    .where('paypalSubscriptionId', '==', billingAgreementId).limit(1).get();
                if (snap.empty) {
                    console.warn(`[PayPalWebhook] User not found for subscription: ${billingAgreementId}`);
                    break;
                }
                const userDoc = snap.docs[0];
                const userData = userDoc.data();
                const months = userData.subscriptionMonths || 1;

                // 만기일 연장
                const currentExpiry = userData.subscriptionExpiresAt?.toDate?.() || new Date();
                const baseDate = currentExpiry > new Date() ? currentExpiry : new Date();
                const newExpiry = new Date(baseDate);
                newExpiry.setMonth(newExpiry.getMonth() + months);

                await userDoc.ref.update({
                    subscriptionExpiresAt: admin.firestore.Timestamp.fromDate(newExpiry),
                    lastRenewedAt: admin.firestore.FieldValue.serverTimestamp(),
                    tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
                console.log(`[PayPalWebhook] ${userDoc.id} → renewed (expires ${newExpiry.toISOString().slice(0,10)})`);
                sendSubscriptionPush(userDoc.id, 'renewal').catch(() => {});
                break;
            }

            // ── 구독 취소 (만료일까지 서비스 유지) ──
            case 'BILLING.SUBSCRIPTION.CANCELLED': {
                const customId = resource.custom_id;
                if (!customId) break;
                await adminDb.collection('users').doc(customId).update({
                    autoRenew: false,
                    tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
                console.log(`[PayPalWebhook] ${customId} → autoRenew off (CANCELLED)`);
                sendSubscriptionPush(customId, 'cancellation').catch(() => {});
                break;
            }

            // ── 구독 만료 / 정지 ──
            case 'BILLING.SUBSCRIPTION.EXPIRED':
            case 'BILLING.SUBSCRIPTION.SUSPENDED': {
                const customId = resource.custom_id;
                if (!customId) break;
                await adminDb.collection('users').doc(customId).update({
                    tier: 'trial',
                    autoRenew: false,
                    planId: null,
                    tierSource: null,
                    paypalSubscriptionId: null,
                    paypalPlanId: null,
                    tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
                });
                console.log(`[PayPalWebhook] ${customId} → trial (${eventType})`);
                sendSubscriptionPush(customId, eventType === 'BILLING.SUBSCRIPTION.SUSPENDED' ? 'billingIssue' : 'expiration').catch(() => {});
                break;
            }

            default:
                console.log(`[PayPalWebhook] Unhandled: ${eventType}`);
        }

        res.status(200).json({ success: true });
    } catch (err) {
        console.error('[PayPalWebhook] Error:', err.message);
        res.status(200).json({ success: false, error: err.message });
    }
});

// ── PayPal 구독 활성화 확인 (클라이언트에서 onApprove 후 호출) ──────────────
// 2026-06-11 보안: 무인증 + body userId 신뢰 → 임의 계정 tier 부여 가능하던 구멍 차단.
// requireAuth + 대상은 항상 본인(req.uid) + 구독 custom_id(생성 시 uid 기록)와 대조.
router.post('/api/paypal-activate', requireAuth, async (req, res) => {
    const { subscriptionId, planId } = req.body;
    const userId = req.uid;
    if (!subscriptionId || !planId) {
        return res.status(400).json({ error: 'subscriptionId, planId required' });
    }
    if (typeof subscriptionId !== 'string' || !/^[A-Za-z0-9-]{4,64}$/.test(subscriptionId)) {
        return res.status(400).json({ error: 'invalid subscriptionId' });
    }
    if (!adminDb) return res.status(500).json({ error: 'Firestore not initialized' });

    try {
        const token = await getPayPalAccessToken();
        const subRes = await axios.get(`${PAYPAL_API}/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`, {
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        });
        let sub = subRes.data;

        // [2026-12-19] 등급은 ACTIVE(실제로 시작된 구독)일 때만 준다.
        //   APPROVED 는 "구매자가 승인만 했고 아직 시작·결제 전" 상태다. 구독 생성은 브라우저에서 일어나므로,
        //   승인만 하고 시작은 안 되는 구독을 만들어 이 주소를 부르면 결제 없이 등급을 받을 수 있었다.
        //   정상 흐름은 승인 직후 바로 ACTIVE 가 되지만, 반영이 조금 늦을 수 있어 잠깐 다시 확인한다.
        //   끝내 ACTIVE 가 아니면 여기서는 올리지 않는다 — 나중에 시작되면 PayPal 웹훅(ACTIVATED)이 올린다.
        for (let i = 0; sub.status === 'APPROVED' && i < PAYPAL_ACTIVATE_TRIES; i++) {
            await new Promise((resolve) => setTimeout(resolve, PAYPAL_ACTIVATE_WAIT_MS));
            const again = await axios.get(`${PAYPAL_API}/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`, {
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            });
            sub = again.data;
        }
        if (sub.status === 'APPROVED') {
            console.warn(`[PayPal] still APPROVED (not started) sub=${subscriptionId} caller=${userId} — 등급 보류`);
            return res.status(409).json({ error: 'subscription_pending' });
        }
        if (sub.status !== 'ACTIVE') {
            return res.status(400).json({ error: `Subscription not active: ${sub.status}` });
        }
        // 구독 생성 시 custom_id=구매자 uid (UpgradeModal 이 항상 넣는다) — 본인 구독만 활성화 가능.
        //   [2026-12-19] custom_id 가 비어 있는 구독도 거절한다(예전엔 비어 있으면 검사를 건너뛰어,
        //   남의 구독 번호나 custom_id 없이 만든 구독으로 등급을 받을 수 있었다).
        if (sub.custom_id !== userId) {
            console.warn(`[PayPal] custom_id mismatch: sub=${sub.custom_id || '(none)'} caller=${userId}`);
            return res.status(403).json({ error: 'Subscription does not belong to this user' });
        }

        const planInfo = PAYPAL_PLAN_MAP[sub.plan_id];
        if (!planInfo) {
            return res.status(400).json({ error: `Unknown plan: ${sub.plan_id}` });
        }

        const nextBilling = sub.billing_info?.next_billing_time;
        const updateData = {
            tier: planInfo.tier,
            planId: planInfo.planId,
            subscriptionMonths: planInfo.months,
            autoRenew: true,
            tierSource: 'paypal',
            paypalSubscriptionId: subscriptionId,
            paypalPlanId: sub.plan_id,
            subscriptionCurrency: 'USD',
            tierUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
            subscriptionStartedAt: admin.firestore.FieldValue.serverTimestamp(),
        };
        if (nextBilling) {
            updateData.subscriptionExpiresAt = admin.firestore.Timestamp.fromDate(new Date(nextBilling));
        }
        await adminDb.collection('users').doc(userId).update(updateData);
        console.log(`[PayPal] Activated: ${userId} → ${planInfo.tier} (${planInfo.planId})`);

        res.json({ success: true, tier: planInfo.tier });
    } catch (err) {
        console.error('[PayPal] Activate error:', err.response?.data || err.message);
        res.status(500).json({ error: err.message });
    }
});

// ── 인앱 포인트 구매 적립 (클라 주도, 인증) ─────────────────────────────────────
//   [2026-06-18 근본수정] RC webhook 의 app_user_id 는 Apple 영수증 핀 때문에 옛 익명 uid 로
//   오염될 수 있어 신뢰 불가. 적립 대상은 "결제를 누른 그 순간 로그인된 검증 Firebase uid"
//   (requireAuth → req.uid) 로 확정한다. dedup + increment + 이력을 단일 트랜잭션으로 원자화 —
//   "멱등토큰만 소진되고 적립 실패" 창을 제거(과거 NOT_FOUND 유실 패턴 차단).
//   멱등키: pointPurchases/{transactionId}. 클라 구매 성공 직후 + 다음 실행 재시도 큐에서 호출.
//
//   [2026-12-19 결제 확인 추가] 예전에는 거래 번호 자리에 아무 문자열이나 보내도 지급했다
//   (번호만 바꿔 반복 호출하면 무한 적립). 이제 아래 둘 중 하나로 "실제 결제"가 확인된 번호만 지급한다.
//     ① RevenueCat 웹훅이 남긴 기록 — pointPurchases/{번호}.status == 'webhook_seen'
//     ② RevenueCat 조회 — 이 uid 의 구매 목록(non_subscriptions)에 그 번호가 있음 (보조 수단)
//        ※ 공식 문서 예시에는 단건 구매 항목에 스토어 거래 번호(store_transaction_id)가 보이지 않는다.
//          응답에 그 필드가 없으면 ②는 그냥 맞지 않고(지급 안 함), ①과 아래 "기다렸다 다시 보기"가 맡는다.
//   ①이 주 경로다: 6/18~12/19 실제 구매 4건(아이폰) 모두 웹훅 기록이 먼저 생기고 앱 확정이 같은 번호로 왔다.
//   안드로이드도 앱이 보내는 번호는 Play 주문 번호(GPA.…)로 웹훅 번호와 같은 종류다(SDK 매핑 기준, 실결제 확인 전).
//   앱의 확정 요청이 웹훅보다 먼저 올 수 있어, ②로도 확인이 안 되면 웹훅을 몇 초 기다렸다 다시 본다.
//   끝내 확인이 안 되면 409 — 앱은 2xx 가 아니면 번호를 재시도 큐에 남겨 다음 실행 때 다시 보낸다
//   (구버전 앱 포함. App.jsx confirmPointPurchase). 그래서 "보류"는 반드시 2xx 가 아니어야 한다.
//   지급 대상은 계속 "요청한 인증 uid"(6/18 결정 유지) — 웹훅의 app_user_id 는 대조에 쓰지 않는다.

// 거래 번호 모양: Apple(숫자), Google(GPA.1234-…), RevenueCat 내부 id, 웹훅 대체 키(<app_user_id>-<ms>).
// Firestore 문서 id 로 쓰이므로 '/' 등은 받지 않는다(예전엔 '/' 가 든 값이 try 밖에서 예외를 냈다).
const TX_ID_RE = /^[A-Za-z0-9._:$~_-]{4,200}$/;
const isValidTxId = (v) => typeof v === 'string' && TX_ID_RE.test(v) && !/^\.+$/.test(v) && !/^__.*__$/.test(v);

// 웹훅을 기다리는 횟수·간격(확정 요청이 웹훅보다 먼저 온 경우). 기본 3회 × 1.5초.
const CONFIRM_WAIT_TRIES = Number(process.env.POINT_CONFIRM_WAIT_TRIES || 3);
const CONFIRM_WAIT_MS = Number(process.env.POINT_CONFIRM_WAIT_MS || 1500);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// RevenueCat 에 물어본다: 이 uid 의 포인트 상품 구매 목록에 이 번호가 있는가.
//   찾으면 { storeId } (스토어 거래 번호 = 웹훅이 쓰는 문서 키), 없거나 조회 실패면 null.
//   RevenueCat 내부 id 로만 맞는 경우에도 문서 키는 스토어 번호로 통일한다 — 같은 구매를
//   두 가지 번호로 두 번 받는 것을 막기 위해서다. 스토어 번호가 없는 항목은 인정하지 않는다.
async function findRcPointPurchase(uid, txId) {
    if (!REVENUECAT_SECRET_KEY) return null;
    try {
        const r = await axios.get(`${REVENUECAT_API}/subscribers/${encodeURIComponent(uid)}`, {
            headers: { Authorization: `Bearer ${REVENUECAT_SECRET_KEY}`, 'Content-Type': 'application/json' },
            timeout: 6000,
        });
        const list = r.data?.subscriber?.non_subscriptions?.[POINTS_PRODUCT_ID];
        if (!Array.isArray(list)) return null;
        for (const p of list) {
            const storeId = p?.store_transaction_id != null ? String(p.store_transaction_id) : '';
            const rcId = p?.id != null ? String(p.id) : '';
            if (!isValidTxId(storeId)) continue;
            if (storeId === txId || (rcId && rcId === txId)) return { storeId };
        }
        return null;
    } catch (e) {
        console.warn('[ConfirmPoint] RevenueCat lookup failed:', e?.response?.status || e?.message);
        return null;
    }
}

router.post('/api/confirm-point-purchase', requireAuth, rateLimit('confirm-point-purchase', { perMinute: 6, perHour: 30 }), async (req, res) => {
    if (!adminDb) return res.status(500).json({ error: 'Firestore not initialized' });
    const uid = req.uid;
    const rawTx = req.body?.transactionId;
    const txId = (typeof rawTx === 'string' || typeof rawTx === 'number') ? String(rawTx).trim() : '';
    if (!txId) return res.status(400).json({ error: 'transactionId required' });
    if (!uid) return res.status(401).json({ error: 'uid required' });
    if (!isValidTxId(txId)) return res.status(400).json({ error: 'invalid transactionId' });

    const purchases = adminDb.collection('pointPurchases');
    const userRef = adminDb.collection('users').doc(uid);
    const FieldValue = admin.firestore.FieldValue;
    const alreadyGranted = () => {
        console.log(`[ConfirmPoint] already granted tx=${txId}`);
        return res.status(200).json({ success: true, granted: 0, alreadyGranted: true });
    };

    try {
        // 이 번호의 기록 상태 — 'claimable'(웹훅이 본 미지급 결제) / 'done'(이미 지급) / 'none'(기록 없음)
        //   status 가 없는 문서는 6/18 이전 방식(웹훅이 그 자리에서 적립한 기록)이라 'done' 으로 본다.
        const recordState = async (id) => {
            const snap = await purchases.doc(id).get();
            if (!snap.exists) return 'none';
            const d = snap.data() || {};
            if (d.status !== 'webhook_seen') return 'done';
            return d.productId === POINTS_PRODUCT_ID ? 'claimable' : 'none';
        };

        let docId = txId;
        let verifiedBy = '';

        // ① 웹훅 기록
        let state = await recordState(txId);
        if (state === 'done') return alreadyGranted();
        if (state === 'claimable') verifiedBy = 'webhook';

        // ② RevenueCat 조회
        if (!verifiedBy) {
            const rc = await findRcPointPurchase(uid, txId);
            if (rc) { docId = rc.storeId; verifiedBy = 'rc_api'; }
        }

        // ③ 웹훅이 아직 안 왔을 수 있다 — 잠깐 기다렸다 다시 본다
        for (let i = 0; !verifiedBy && i < CONFIRM_WAIT_TRIES; i++) {
            await sleep(CONFIRM_WAIT_MS);
            state = await recordState(txId);
            if (state === 'done') return alreadyGranted();
            if (state === 'claimable') verifiedBy = 'webhook';
        }

        if (!verifiedBy) {
            // 결제가 확인되지 않음 — 지급하지 않는다. 진짜 구매라면 웹훅 도착 뒤 앱의 재시도에서 지급된다.
            console.warn(`[ConfirmPoint] UNVERIFIED tx=${txId} uid=${uid} — 지급 보류(409)`);
            return res.status(409).json({ error: 'purchase_not_verified', pending: true });
        }

        const purchaseRef = purchases.doc(docId);
        const granted = await adminDb.runTransaction(async (t) => {
            const snap = await t.get(purchaseRef);
            // 미지급 기록(webhook_seen)이거나 기록이 아직 없을 때만 지급 — 그 밖은 이미 지급된 것(멱등 skip)
            if (snap.exists && snap.data().status !== 'webhook_seen') return false;
            // users 본문 increment(set+merge: 문서 부재 시 0 기준 생성) — 실결제 통화라 발열 가드상 통계류 아님.
            t.set(userRef, {
                bonusPoints: FieldValue.increment(POINTS_AMOUNT),
                bonusLastGrantedAt: FieldValue.serverTimestamp(),
            }, { merge: true });
            // 이력 (grantBonusPoints 와 동일 스키마 — bonusEvents 서브컬렉션)
            t.set(userRef.collection('bonusEvents').doc(), {
                source: 'pointPurchase',
                amount: POINTS_AMOUNT,
                meta: { txId: docId, via: 'client', verifiedBy },
                createdAt: FieldValue.serverTimestamp(),
            });
            // 멱등토큰 확정 (webhook_seen 이 먼저 와 있으면 granted 로 승격)
            t.set(purchaseRef, {
                uid,
                status: 'granted',
                source: 'client',
                verifiedBy,
                productId: POINTS_PRODUCT_ID,
                amount: POINTS_AMOUNT,
                grantedAt: FieldValue.serverTimestamp(),
            }, { merge: true });
            return true;
        });
        if (!granted) return alreadyGranted();
        console.log(`[ConfirmPoint] +${POINTS_AMOUNT}pt to ${uid} (tx=${docId}, verifiedBy=${verifiedBy})`);
        return res.status(200).json({ success: true, granted: POINTS_AMOUNT, alreadyGranted: false });
    } catch (e) {
        console.error('[ConfirmPoint] failed:', e?.message);
        return res.status(500).json({ error: 'grant failed' });
    }
});

module.exports = router;
