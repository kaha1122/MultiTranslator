// FCM push 전송 유틸 — firebase-admin messaging 사용
// 토큰은 users/{uid}.fcmTokens 배열에 저장됨 (최신 기기 다중 지원)
// 유효하지 않은 토큰은 자동 정리
const { admin, adminDb } = require('../config/firebase');

// deviceLang → 10개 언어 지원. 그 외는 en fallback
const SUPPORTED_LANGS = ['ko', 'en', 'ja', 'zh-CN', 'vi', 'fr', 'de', 'es', 'ru', 'pt-BR'];

function pickLang(deviceLang) {
    if (!deviceLang) return 'en';
    if (SUPPORTED_LANGS.includes(deviceLang)) return deviceLang;
    // zh → zh-CN, pt → pt-BR 등
    if (deviceLang.startsWith('zh')) return 'zh-CN';
    if (deviceLang.startsWith('pt')) return 'pt-BR';
    const short = deviceLang.split('-')[0];
    if (SUPPORTED_LANGS.includes(short)) return short;
    return 'en';
}

// 푸시 발송용 언어 선택 — 사용자가 앱에서 선택한 UI 언어(sourceLang) 우선
// deviceLang은 첫 가입 시 navigator.language에서 한 번만 저장되어 갱신되지 않으므로
// 한국 사용자가 영어 브라우저로 가입하면 deviceLang='en'으로 굳어짐 → sourceLang이 진짜 선호
function pickLangForUser(userData) {
    return pickLang(userData?.sourceLang || userData?.deviceLang);
}

// 알림 템플릿 — 서버 측 10개 언어 번역
// 클라이언트의 src/locales와 분리 관리 (서버는 필요한 key만)
const PUSH_MESSAGES = {
    renewal: {
        'en':    { title: '✅ Subscription Renewed', body: 'Your subscription has been renewed. Thank you for your continued support.' },
        'ko':    { title: '✅ 구독 갱신 완료', body: '구독이 갱신되었습니다. 계속 이용해 주셔서 감사합니다.' },
        'ja':    { title: '✅ サブスク更新完了', body: 'サブスクリプションが更新されました。引き続きご利用いただきありがとうございます。' },
        'zh-CN': { title: '✅ 订阅已续订', body: '您的订阅已续订。感谢您的持续支持。' },
        'vi':    { title: '✅ Đã gia hạn gói đăng ký', body: 'Gói đăng ký của bạn đã được gia hạn. Cảm ơn bạn đã tiếp tục sử dụng.' },
        'fr':    { title: '✅ Abonnement renouvelé', body: 'Votre abonnement a été renouvelé. Merci pour votre fidélité.' },
        'de':    { title: '✅ Abo verlängert', body: 'Ihr Abonnement wurde verlängert. Vielen Dank für Ihre Treue.' },
        'es':    { title: '✅ Suscripción renovada', body: 'Tu suscripción se ha renovado. Gracias por tu continuo apoyo.' },
        'ru':    { title: '✅ Подписка продлена', body: 'Ваша подписка была продлена. Спасибо за вашу поддержку.' },
        'pt-BR': { title: '✅ Assinatura renovada', body: 'Sua assinatura foi renovada. Obrigado pela sua fidelidade.' },
    },
    expiration: {
        'en':    { title: '⚠️ Subscription Expired', body: 'Your subscription has expired. Renew to keep learning.' },
        'ko':    { title: '⚠️ 구독 만료', body: '구독이 만료되었습니다. 계속 학습하시려면 갱신이 필요합니다.' },
        'ja':    { title: '⚠️ サブスク期限切れ', body: 'サブスクリプションの有効期限が切れました。' },
        'zh-CN': { title: '⚠️ 订阅已到期', body: '您的订阅已到期，续订以继续学习。' },
        'vi':    { title: '⚠️ Gói đăng ký đã hết hạn', body: 'Hãy gia hạn để tiếp tục học tập.' },
        'fr':    { title: '⚠️ Abonnement expiré', body: 'Votre abonnement a expiré.' },
        'de':    { title: '⚠️ Abo abgelaufen', body: 'Ihr Abonnement ist abgelaufen.' },
        'es':    { title: '⚠️ Suscripción vencida', body: 'Renueva para seguir aprendiendo.' },
        'ru':    { title: '⚠️ Подписка истекла', body: 'Продлите, чтобы продолжить обучение.' },
        'pt-BR': { title: '⚠️ Assinatura expirada', body: 'Renove para continuar aprendendo.' },
    },
    billingIssue: {
        'en':    { title: '❗ Payment Issue', body: 'We couldn’t process your payment. Please update your payment method.' },
        'ko':    { title: '❗ 결제 문제 발생', body: '결제에 실패했습니다. 결제 수단을 확인해 주세요.' },
        'ja':    { title: '❗ 決済エラー', body: '決済に失敗しました。お支払い方法をご確認ください。' },
        'zh-CN': { title: '❗ 付款失败', body: '请更新您的付款方式。' },
        'vi':    { title: '❗ Lỗi thanh toán', body: 'Vui lòng cập nhật phương thức thanh toán.' },
        'fr':    { title: '❗ Problème de paiement', body: 'Veuillez mettre à jour votre moyen de paiement.' },
        'de':    { title: '❗ Zahlungsproblem', body: 'Bitte aktualisieren Sie Ihre Zahlungsmethode.' },
        'es':    { title: '❗ Problema de pago', body: 'Actualiza tu método de pago.' },
        'ru':    { title: '❗ Проблема с оплатой', body: 'Обновите способ оплаты.' },
        'pt-BR': { title: '❗ Problema no pagamento', body: 'Atualize sua forma de pagamento.' },
    },
    cancellation: {
        'en':    { title: 'ℹ️ Auto-renew Cancelled', body: 'You can keep using until the expiration date.' },
        'ko':    { title: 'ℹ️ 자동 갱신 해제', body: '만료일까지는 계속 이용하실 수 있습니다.' },
        'ja':    { title: 'ℹ️ 自動更新オフ', body: '有効期限までご利用いただけます。' },
        'zh-CN': { title: 'ℹ️ 已关闭自动续订', body: '到期前可继续使用。' },
        'vi':    { title: 'ℹ️ Đã tắt tự động gia hạn', body: 'Bạn có thể tiếp tục dùng đến ngày hết hạn.' },
        'fr':    { title: 'ℹ️ Renouvellement désactivé', body: 'Utilisable jusqu’à la date d’expiration.' },
        'de':    { title: 'ℹ️ Auto-Verlängerung aus', body: 'Nutzbar bis zum Ablaufdatum.' },
        'es':    { title: 'ℹ️ Renovación automática desactivada', body: 'Puedes usar hasta la fecha de vencimiento.' },
        'ru':    { title: 'ℹ️ Автопродление отключено', body: 'Использование до даты окончания подписки.' },
        'pt-BR': { title: 'ℹ️ Renovação automática desativada', body: 'Você pode usar até a data de expiração.' },
    },
    // Re-engagement Push — 미접속 D1/D3/D5(starter/null) 또는 D2/D4/D6(engaged/subscriber)
    reengagement_starter: {
        'ko':    { title: 'PronunFit과 함께 오늘의 학습 진행해 보실까요?', body: '어학 공부는 매일매일 꾸준히 학습을 이어가는게 중요하니까요' },
        'en':    { title: "Ready for today's learning with PronunFit?", body: 'Daily practice is the key to mastering a language.' },
        'ja':    { title: 'PronunFitで今日の学習を始めてみませんか？', body: '語学学習は毎日コツコツ続けることが大切です' },
        'zh-CN': { title: '今天和 PronunFit 一起学习吧？', body: '语言学习贵在每天坚持' },
        'vi':    { title: 'Cùng PronunFit học bài hôm nay nhé?', body: 'Học ngoại ngữ quan trọng là duy trì đều đặn mỗi ngày' },
        'es':    { title: '¿Empezamos el aprendizaje de hoy con PronunFit?', body: 'Aprender un idioma es practicar un poco cada día.' },
        'fr':    { title: "On commence l'apprentissage du jour avec PronunFit ?", body: "Apprendre une langue, c'est pratiquer un peu chaque jour." },
        'de':    { title: 'Lust, heute mit PronunFit zu lernen?', body: 'Beim Sprachenlernen kommt es auf tägliche Übung an.' },
        'ru':    { title: 'Готовы продолжить обучение с PronunFit сегодня?', body: 'В изучении языка важна ежедневная практика.' },
        'pt-BR': { title: 'Vamos começar o estudo de hoje com o PronunFit?', body: 'Aprender um idioma é praticar todos os dias.' },
    },
    reengagement_engaged: {
        'ko':    { title: 'PronunFit과 함께 오늘도 학습을 계속 이어가 볼까요?', body: '발음 통과 카드 3장 학습으로 Streak 완성해 가세요' },
        'en':    { title: "Let's keep learning with PronunFit today!", body: 'Pass 3 pronunciation cards today and keep your Streak going.' },
        'ja':    { title: 'PronunFitで今日も学習を続けましょう！', body: '発音合格カード3枚で今日もStreakを伸ばしましょう' },
        'zh-CN': { title: '今天也和 PronunFit 一起继续学习吧！', body: '完成3张发音通过卡片，延续你的Streak' },
        'vi':    { title: 'Cùng PronunFit tiếp tục học hôm nay nhé!', body: 'Hoàn thành 3 thẻ phát âm đạt chuẩn để duy trì Streak của bạn' },
        'es':    { title: '¡Sigamos aprendiendo hoy con PronunFit!', body: 'Aprueba 3 tarjetas de pronunciación hoy y mantén tu Streak.' },
        'fr':    { title: "Continuons l'apprentissage aujourd'hui avec PronunFit !", body: "Validez 3 cartes de prononciation aujourd'hui et entretenez votre Streak." },
        'de':    { title: 'Lass uns heute mit PronunFit weiterlernen!', body: 'Bestehe heute 3 Aussprachekarten und halte deinen Streak am Leben.' },
        'ru':    { title: 'Продолжим учиться сегодня с PronunFit!', body: 'Сдайте 3 карточки на произношение сегодня и сохраните свой Streak.' },
        'pt-BR': { title: 'Vamos continuar aprendendo hoje com o PronunFit!', body: 'Aprove 3 cartões de pronúncia hoje e mantenha seu Streak.' },
    },
    // Phase 2: Streak 위험 푸시 — 오늘 미달성 + streakCurrent >= 3 유저에게 현지 22시 발송
    // {n} placeholder는 sendStreakRiskPush에서 streakCurrent로 치환됨
    streak_risk: {
        'ko':    { title: '⚠️ Streak {n}일 끊길 수 있어요!', body: '오늘 학습이 아직이에요. 카드 한 장만이라도!' },
        'en':    { title: '⚠️ Streak of {n} days at risk!', body: "You haven't practiced today. Just one card!" },
        'ja':    { title: '⚠️ Streak {n}日途切れそう！', body: '今日まだ学習していません。カード1枚だけでも！' },
        'zh-CN': { title: '⚠️ Streak {n} 天可能中断！', body: '今天还没学习。哪怕一张卡也好！' },
        'vi':    { title: '⚠️ Streak {n} ngày có thể đứt!', body: 'Hôm nay bạn chưa học. Chỉ 1 thẻ thôi!' },
        'es':    { title: '⚠️ ¡Streak de {n} días en riesgo!', body: 'Hoy aún no has practicado. ¡Solo una tarjeta!' },
        'fr':    { title: '⚠️ Streak de {n} jours en danger !', body: "Vous n'avez pas pratiqué aujourd'hui. Une seule carte !" },
        'de':    { title: '⚠️ Streak von {n} Tagen in Gefahr!', body: 'Heute noch nicht gelernt. Nur eine Karte!' },
        'ru':    { title: '⚠️ Streak {n} дней под угрозой!', body: 'Сегодня ещё не занимались. Хотя бы одна карточка!' },
        'pt-BR': { title: '⚠️ Streak de {n} dias em risco!', body: 'Hoje ainda não praticou. Só um cartão!' },
    },
};

function renderMessage(type, deviceLang) {
    const tpl = PUSH_MESSAGES[type];
    if (!tpl) return null;
    const lang = pickLang(deviceLang);
    return tpl[lang] || tpl['en'];
}

// userData 기반 메시지 렌더 — sourceLang 우선
function renderMessageForUser(type, userData) {
    const tpl = PUSH_MESSAGES[type];
    if (!tpl) return null;
    const lang = pickLangForUser(userData);
    return tpl[lang] || tpl['en'];
}


// ── PronunFit 마케팅 푸시 주간 상한(2026-12-21 대표 승인) ─────────────────────────────
// 배경: GA4 28일(11-23~12-20) 안드로이드 기준 27명에게 364건(1인 약 13건), 열기 2.2%·지움 57%.
//   복귀(D1~D6)·Streak 위험(22시)·Streak 리마인더(13시)가 서로 모르고 각자 발송하던 구조.
// 규칙: 이 세 종류를 합쳐 1인당 최근 7일 PF_PUSH_WEEKLY_CAP건(기본 3)까지, 그리고 직전 발송과
//   PF_PUSH_MIN_GAP_HOURS시간(기본 20) 이상 간격 — 하루에 두 건 몰려 주초에 상한을 다 쓰는 것 방지.
//   구독·결제 알림(sendSubscriptionPush)은 대상 아님. 0으로 두면 각 규칙 끔(env만 바꾸면 즉시 원복).
// 기록: users/{uid}.pfPushLog = 최근 발송 시각(ms) 배열(7일 지난 것은 기록 시 정리).
const PF_PUSH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
function envInt(name, def) {
    const v = parseInt(process.env[name] ?? '', 10);
    return Number.isFinite(v) && v >= 0 ? v : def;
}
function pfPushCap() { return envInt('PF_PUSH_WEEKLY_CAP', 3); }
function pfPushMinGapMs() { return envInt('PF_PUSH_MIN_GAP_HOURS', 20) * 60 * 60 * 1000; }

// 보낼 수 있는지 판정 — { reason: 'weekly-cap'|'min-gap'|null, recent: number[] }
function checkPushBudget(userData, nowMs = Date.now()) {
    const log = Array.isArray(userData?.pfPushLog) ? userData.pfPushLog : [];
    const recent = log.map(Number).filter((t) => Number.isFinite(t) && nowMs - t < PF_PUSH_WINDOW_MS && t <= nowMs);
    const cap = pfPushCap();
    if (cap > 0 && recent.length >= cap) return { reason: 'weekly-cap', recent };
    const gap = pfPushMinGapMs();
    if (gap > 0 && recent.length && nowMs - Math.max(...recent) < gap) return { reason: 'min-gap', recent };
    return { reason: null, recent };
}

// 실제 도달(성공 1건 이상) 후 기록 — 실패해도 발송 결과에는 영향 없음
async function recordPushSent(uid, recent, nowMs = Date.now()) {
    if (pfPushCap() === 0 && pfPushMinGapMs() === 0) return; // 규칙 꺼짐 — 기록도 생략
    try {
        await adminDb.collection('users').doc(uid).update({ pfPushLog: [...recent, nowMs].slice(-20) });
    } catch (e) {
        console.warn('[PushBudget] record failed:', uid, e.message);
    }
}

/**
 * 특정 유저에게 구독 이벤트 푸시 전송
 * @param {string} uid — Firestore users 문서 ID
 * @param {'renewal'|'expiration'|'billingIssue'|'cancellation'} type
 * @param {object} [dataExtras] — 클라이언트에 전달할 추가 데이터 (예: screen: 'subscription')
 */
async function sendSubscriptionPush(uid, type, dataExtras = {}) {
    if (!admin?.messaging || !adminDb) return { ok: false, reason: 'admin-not-init' };

    try {
        const snap = await adminDb.collection('users').doc(uid).get();
        if (!snap.exists) return { ok: false, reason: 'user-not-found' };
        const data = snap.data();

        // 사용자 opt-out 존중
        if (data.subscriptionAlertOptOut === true) {
            return { ok: false, reason: 'opted-out' };
        }

        const tokens = Array.isArray(data.fcmTokens) ? data.fcmTokens.filter(Boolean) : [];
        if (tokens.length === 0) return { ok: false, reason: 'no-tokens' };

        const msg = renderMessageForUser(type, data);
        if (!msg) return { ok: false, reason: 'unknown-type' };

        const response = await admin.messaging().sendEachForMulticast({
            tokens,
            notification: { title: msg.title, body: msg.body },
            data: { type, screen: 'subscription', ...dataExtras },
            android: { priority: 'high' },
            apns: { payload: { aps: { sound: 'default' } } },
        });

        // 실패 토큰 정리 — 등록 해제된 기기의 오래된 토큰 제거
        const staleTokens = [];
        response.responses.forEach((r, i) => {
            if (!r.success) {
                const code = r.error?.code || '';
                if (code === 'messaging/registration-token-not-registered' ||
                    code === 'messaging/invalid-registration-token' ||
                    code === 'messaging/invalid-argument') {
                    staleTokens.push(tokens[i]);
                }
            }
        });
        if (staleTokens.length > 0) {
            const remaining = tokens.filter(t => !staleTokens.includes(t));
            await adminDb.collection('users').doc(uid).update({ fcmTokens: remaining });
            console.log(`[Push] ${uid} — cleaned ${staleTokens.length} stale tokens`);
        }

        console.log(`[Push] ${uid} ← ${type}: sent=${response.successCount}, failed=${response.failureCount}`);
        return { ok: true, sent: response.successCount, failed: response.failureCount };
    } catch (e) {
        console.warn('[Push] sendSubscriptionPush failed:', e.message);
        return { ok: false, reason: e.message };
    }
}

/**
 * Re-engagement push 전송 (D1/D3/D5/D2/D4/D6 미접속 유저)
 * @param {string} uid
 * @param {{ doc?: object, type: 'reengagement_starter'|'reengagement_engaged', window: 'D1'|'D2'|'D3'|'D4'|'D5'|'D6', dryRun?: boolean }} opts
 *   - doc: 이미 읽어둔 user data (cron이 batch loop에서 재사용해 read 절감). 없으면 내부에서 fetch
 *   - dryRun: true면 메시지 렌더만 하고 실제 발송 안 함
 */
async function sendReengagementPush(uid, { doc, type, window, dryRun = false } = {}) {
    if (!admin?.messaging || !adminDb) return { ok: false, reason: 'admin-not-init' };
    try {
        let data = doc;
        if (!data) {
            const snap = await adminDb.collection('users').doc(uid).get();
            if (!snap.exists) return { ok: false, reason: 'user-not-found' };
            data = snap.data();
        }

        // 사용자 opt-out 존중 (re-engagement 전용 플래그)
        if (data.reengagementOptOut === true) {
            return { ok: false, reason: 'opted-out' };
        }

        const tokens = Array.isArray(data.fcmTokens) ? data.fcmTokens.filter(Boolean) : [];
        if (tokens.length === 0) return { ok: false, reason: 'no-tokens' };

        // 주간 상한·최소 간격(2026-12-21) — dryRun에도 같은 판정을 보여 준다. capped=true는 실패가 아니라 skip.
        const budget = checkPushBudget(data);
        if (budget.reason) return { ok: false, reason: budget.reason, capped: true };

        const msg = renderMessageForUser(type, data);
        if (!msg) return { ok: false, reason: 'unknown-type' };

        if (dryRun) {
            return {
                ok: true, dryRun: true, sent: 0, failed: 0,
                preview: {
                    title: msg.title, body: msg.body,
                    lang: pickLangForUser(data),
                    sourceLang: data.sourceLang || null,
                    deviceLang: data.deviceLang || null,
                    tokens: tokens.length,
                },
            };
        }

        const response = await admin.messaging().sendEachForMulticast({
            tokens,
            notification: { title: msg.title, body: msg.body },
            data: { type, window, screen: 'home' },
            android: { priority: 'high' },
            apns: { payload: { aps: { sound: 'default' } } },
        });

        // 실패 토큰 정리
        const staleTokens = [];
        response.responses.forEach((r, i) => {
            if (!r.success) {
                const code = r.error?.code || '';
                if (code === 'messaging/registration-token-not-registered' ||
                    code === 'messaging/invalid-registration-token' ||
                    code === 'messaging/invalid-argument') {
                    staleTokens.push(tokens[i]);
                }
            }
        });
        if (staleTokens.length > 0) {
            const remaining = tokens.filter(t => !staleTokens.includes(t));
            await adminDb.collection('users').doc(uid).update({ fcmTokens: remaining });
            console.log(`[Reengagement] ${uid} — cleaned ${staleTokens.length} stale tokens`);
        }

        if (response.successCount > 0) await recordPushSent(uid, budget.recent);
        console.log(`[Reengagement] ${uid} ← ${type}/${window}: sent=${response.successCount}, failed=${response.failureCount}`);
        return { ok: true, sent: response.successCount, failed: response.failureCount };
    } catch (e) {
        console.warn('[Reengagement] sendReengagementPush failed:', e.message);
        return { ok: false, reason: e.message };
    }
}

/**
 * Phase 2: Streak 위험 푸시 — 오늘 미달성 + streakCurrent >= 3 유저에게 현지 22시 발송
 * @param {string} uid
 * @param {{ doc?: object, streakCurrent: number, dryRun?: boolean }} opts
 *   - doc: 이미 읽어둔 user data (cron이 재사용해 read 절감). 없으면 내부에서 fetch
 *   - streakCurrent: 메시지 {n} placeholder 치환용 (cron이 user doc에서 읽어 전달)
 *   - dryRun: true면 메시지 렌더만 하고 실제 발송 안 함
 */
async function sendStreakRiskPush(uid, { doc, streakCurrent, dryRun = false } = {}) {
    if (!admin?.messaging || !adminDb) return { ok: false, reason: 'admin-not-init' };
    try {
        let data = doc;
        if (!data) {
            const snap = await adminDb.collection('users').doc(uid).get();
            if (!snap.exists) return { ok: false, reason: 'user-not-found' };
            data = snap.data();
        }

        // 사용자 opt-out 존중 (Streak 리마인더 전용 플래그)
        if (data.streakRiskOptOut === true) {
            return { ok: false, reason: 'opted-out' };
        }

        const tokens = Array.isArray(data.fcmTokens) ? data.fcmTokens.filter(Boolean) : [];
        if (tokens.length === 0) return { ok: false, reason: 'no-tokens' };

        // 주간 상한·최소 간격(2026-12-21) — dryRun에도 같은 판정을 보여 준다. capped=true는 실패가 아니라 skip.
        const budget = checkPushBudget(data);
        if (budget.reason) return { ok: false, reason: budget.reason, capped: true };

        const tpl = PUSH_MESSAGES['streak_risk'];
        const lang = pickLangForUser(data);
        const base = tpl[lang] || tpl['en'];
        const n = Number.isFinite(streakCurrent) ? Math.floor(streakCurrent) : (data.streakCurrent || 0);
        const msg = {
            title: base.title.replace(/\{n\}/g, String(n)),
            body: base.body.replace(/\{n\}/g, String(n)),
        };

        if (dryRun) {
            return {
                ok: true, dryRun: true, sent: 0, failed: 0,
                preview: {
                    title: msg.title, body: msg.body,
                    lang, streakCurrent: n,
                    sourceLang: data.sourceLang || null,
                    deviceLang: data.deviceLang || null,
                    tokens: tokens.length,
                },
            };
        }

        const response = await admin.messaging().sendEachForMulticast({
            tokens,
            notification: { title: msg.title, body: msg.body },
            data: { type: 'streak_risk', screen: 'home' },
            android: { priority: 'high' },
            apns: { payload: { aps: { sound: 'default' } } },
        });

        // 실패 토큰 정리
        const staleTokens = [];
        response.responses.forEach((r, i) => {
            if (!r.success) {
                const code = r.error?.code || '';
                if (code === 'messaging/registration-token-not-registered' ||
                    code === 'messaging/invalid-registration-token' ||
                    code === 'messaging/invalid-argument') {
                    staleTokens.push(tokens[i]);
                }
            }
        });
        if (staleTokens.length > 0) {
            const remaining = tokens.filter(t => !staleTokens.includes(t));
            await adminDb.collection('users').doc(uid).update({ fcmTokens: remaining });
            console.log(`[StreakRisk] ${uid} — cleaned ${staleTokens.length} stale tokens`);
        }

        if (response.successCount > 0) await recordPushSent(uid, budget.recent);
        console.log(`[StreakRisk] ${uid} ← streak=${n}: sent=${response.successCount}, failed=${response.failureCount}`);
        return { ok: true, sent: response.successCount, failed: response.failureCount };
    } catch (e) {
        console.warn('[StreakRisk] sendStreakRiskPush failed:', e.message);
        return { ok: false, reason: e.message };
    }
}

/**
 * Streak 정기 리마인더 — local 13:00 발송 (2026-05-18 신설)
 * streakCurrent 기반 bucket으로 personalize된 톤. 발송 시점에 Firestore에서 streakCurrent를
 * 새로 읽기 때문에 옛 메시지가 박히는 LocalNotifications 회귀(0518 fix)가 사라짐.
 * @param {string} uid
 * @param {{ doc?: object, streakCurrent: number, now?: Date, dryRun?: boolean }} opts
 */
async function sendStreakReminderPush(uid, { doc, streakCurrent, now, dryRun = false } = {}) {
    if (!admin?.messaging || !adminDb) return { ok: false, reason: 'admin-not-init' };
    const { pickStreakReminderMessage } = require('./streakReminderPool');
    try {
        let data = doc;
        if (!data) {
            const snap = await adminDb.collection('users').doc(uid).get();
            if (!snap.exists) return { ok: false, reason: 'user-not-found' };
            data = snap.data();
        }

        // 사용자 opt-out 존중 (streak risk 22시와 별개 플래그 — 13시 정기 리마인더 전용)
        if (data.streakReminderOptOut === true) {
            return { ok: false, reason: 'opted-out' };
        }

        const tokens = Array.isArray(data.fcmTokens) ? data.fcmTokens.filter(Boolean) : [];
        if (tokens.length === 0) return { ok: false, reason: 'no-tokens' };

        // 주간 상한·최소 간격(2026-12-21) — dryRun에도 같은 판정을 보여 준다. capped=true는 실패가 아니라 skip.
        const budget = checkPushBudget(data);
        if (budget.reason) return { ok: false, reason: budget.reason, capped: true };

        const lang = pickLangForUser(data);
        const n = Number.isFinite(streakCurrent) ? Math.floor(streakCurrent) : (data.streakCurrent || 0);
        const msg = pickStreakReminderMessage(n, lang, now || new Date());

        if (dryRun) {
            return {
                ok: true, dryRun: true, sent: 0, failed: 0,
                preview: {
                    title: msg.title, body: msg.body,
                    bucket: msg.bucket, variantIdx: msg.variantIdx,
                    lang, streakCurrent: n,
                    sourceLang: data.sourceLang || null,
                    deviceLang: data.deviceLang || null,
                    tokens: tokens.length,
                },
            };
        }

        const response = await admin.messaging().sendEachForMulticast({
            tokens,
            notification: { title: msg.title, body: msg.body },
            data: { type: 'streak_reminder', bucket: msg.bucket, screen: 'home' },
            android: { priority: 'high' },
            apns: { payload: { aps: { sound: 'default' } } },
        });

        // 실패 토큰 정리
        const staleTokens = [];
        response.responses.forEach((r, i) => {
            if (!r.success) {
                const code = r.error?.code || '';
                if (code === 'messaging/registration-token-not-registered' ||
                    code === 'messaging/invalid-registration-token' ||
                    code === 'messaging/invalid-argument') {
                    staleTokens.push(tokens[i]);
                }
            }
        });
        if (staleTokens.length > 0) {
            const remaining = tokens.filter(t => !staleTokens.includes(t));
            await adminDb.collection('users').doc(uid).update({ fcmTokens: remaining });
            console.log(`[StreakReminder] ${uid} — cleaned ${staleTokens.length} stale tokens`);
        }

        if (response.successCount > 0) await recordPushSent(uid, budget.recent);
        console.log(`[StreakReminder] ${uid} ← bucket=${msg.bucket}/streak=${n}: sent=${response.successCount}, failed=${response.failureCount}`);
        return { ok: true, sent: response.successCount, failed: response.failureCount, bucket: msg.bucket };
    } catch (e) {
        console.warn('[StreakReminder] sendStreakReminderPush failed:', e.message);
        return { ok: false, reason: e.message };
    }
}

module.exports = { sendSubscriptionPush, sendReengagementPush, sendStreakRiskPush, sendStreakReminderPush, checkPushBudget };
