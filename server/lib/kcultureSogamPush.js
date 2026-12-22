// ── K-DramaAnyLang 소감 푸시 — 수신자 현지 시각 09시·20시에 하루 2건 ──────────────
// 2026-09-04 도입(사용자 결정). PronunFit 재참여 크론(routes/reengagement.js, Render Cron 매시간)이
// 매시간 이 함수를 fire-and-forget으로 호출한다 — Render 대시보드 작업 없이 시간 단위 해상도를 얻는다.
//
// 대상: users/{uid}/pushTokens/* 전부(collectionGroup). 토큰 문서의 `tz`(IANA, 클라 push.js가 등록 시 저장)로
//   현지 시각을 계산한다. tz가 없으면 언어별 대표 시간대로 폴백. `sogam === false`(설정 토글 OFF)는 제외.
// 선택(2026-09-05 개정 — 사용자 결정): 후보 풀 = ① 페르소나 14계정(sogam-*/reply-*@kdramaanylang.com)이 올린 글
//   (자동 게시분 + 사용자가 그 계정으로 직접 게시한 분 — 소감 자동 게시가 같은 날 폐지돼 `sogamAuto` 마커만으론 풀이 멈춘다)
//   ② Dari 리뷰(posts where curator==true). **7일 신선도 상한** — 7일 안에 새 글이 없으면 그 슬롯은 보내지 않는다
//   (종전 24h→7일→전체 폴백은 옛글을 하루 2번 영원히 재탕하는 구조라 폐기). 수신자 언어와 같은 글 우선, 없으면 랜덤
//   (앱에 AI 번역이 있어 언어가 달라도 읽을 수 있다 — 2026-09-04). 같은 글은 기기당 1회(토큰 문서 `sogamSent`).
// 2026-09-24 개정(사용자 결정): ③ **실사용자 리뷰**(페르소나·Dari가 아닌 posts, 작품 태그 있는 글)를 후보에 추가하고
//   **최우선**으로 뽑는다(실사용자 → 페르소나·Dari 순, 각 단계 안에서 기존 24h/7일·같은 언어 우선 규칙 그대로).
//   작성자 본인에게도 자기 글 알림을 보낸다(제외하지 않음 — "내 글이 알림으로 나간다"는 사실 자체가 동기 부여).
// 멱등: 토큰 문서 `sogamLastSlot = 'YYYY-MM-DD-HH'`(현지 날짜·슬롯)로 같은 슬롯 재발송 차단(크론 재시도 안전).
// 죽은 토큰은 kculturePush.pruneDeadTokens로 즉시 삭제.
// 2026-12-21 문구 2종 비교(대표 승인 — 마케팅 W52 제안 2): 기기(토큰 문서 id)마다 A/B를 고정 배정.
//   A = 기존 sogam_new("{name}님이 「{title}」의 리뷰를 남기셨습니다."), B = sogam_new_b("「{title}」 보고 계세요? 방금 새 리뷰가 올라왔어요 👀").
//   열기 측정: 설치된 앱(NativePushHandler)이 알림 탭 때 토큰 문서에 lastFgKind='tap'·lastFgAt·lastFgTitle을 남긴다(9/5부터, OTA 불필요).
//   매시간 실행마다 "마지막 소감 발송 뒤 12시간 안의 탭"을 그 발송 문구로 1회 집계한다. 안드로이드는 탭 기록에 제목이 비어 있어
//   (12/22 실데이터 확인) 제목이 같거나 비어 있으면 인정 — 그 사이 다른 KDL 알림을 눌렀다면 섞일 수 있다(드묾).
//   집계: kc_push_stats/sogam_ab.days.{KST날짜}.{a|b}.{sent|tap}. 끄기: env SOGAM_AB=off(모두 A, 집계는 계속).
const crypto = require('crypto');
const admin = require('firebase-admin');
const { kcultureApp, kcultureDb, kcultureAuth } = require('../config/firebaseKculture');
const { buildTokenMessage, pruneDeadTokens, resolveLang, getPushFlags, TEXTS, FALLBACK } = require('./kculturePush');

const FRESH_MS = 7 * 24 * 3600e3;      // 후보 신선도 상한
const SENT_KEEP = 50;                   // 토큰 문서에 남기는 최근 발송 postId 수
// 페르소나 계정 이메일 — lib/sogam.js(sogam-{lang}) · lib/replyAutopost.js(reply-{lang})와 동일 규칙. 언어 추가 시 양쪽 동기.
const PERSONA_LANGS = ['ko', 'en', 'id', 'ru', 'es', 'ar', 'vi'];
const PERSONA_EMAILS = ['sogam', 'reply'].flatMap((p) => PERSONA_LANGS.map((l) => `${p}-${l}@kdramaanylang.com`));
let personaUidsCache = null; // 프로세스 수명 캐시 — 계정은 고정이라 매시간 재조회 불필요
async function personaUids() {
    if (personaUidsCache) return personaUidsCache;
    const uids = [];
    for (const email of PERSONA_EMAILS) {
        try { uids.push((await kcultureAuth.getUserByEmail(email)).uid); } catch { /* 미생성 계정은 건너뜀 */ }
    }
    if (uids.length) personaUidsCache = uids;
    return uids;
}

const TAP_WINDOW_MS = 12 * 3600e3;     // 발송 뒤 이 시간 안의 탭만 그 발송의 열기로 본다(슬롯 간격 11시간)
// 기기별 고정 배정 — 토큰 문서 id 해시의 마지막 비트. 같은 기기는 계속 같은 문구를 받는다.
function abVariant(tokenDocId) {
    if (String(process.env.SOGAM_AB || '').toLowerCase() === 'off') return 'a';
    return crypto.createHash('md5').update(String(tokenDocId)).digest()[15] % 2 ? 'b' : 'a';
}
const msOf = (v) => (typeof v?.toMillis === 'function' ? v.toMillis() : (v instanceof Date ? v.getTime() : (Number.isFinite(v) ? v : 0)));
// 직전 소감 발송에 대한 탭인지 — 이미 센 탭(sogamTapSeen)은 다시 세지 않는다
function tapOfLastSogam(t) {
    if (t.lastFgKind !== 'tap' || !t.sogamLastVariant) return null;
    const fg = msOf(t.lastFgAt); const sent = msOf(t.sogamLastAt);
    if (!fg || !sent || fg <= sent || fg - sent > TAP_WINDOW_MS) return null;
    if (t.sogamTapSeen === fg) return null;
    const title = String(t.lastFgTitle || '');
    if (title && title !== String(t.sogamLastTitle || '').slice(0, 80)) return null; // 다른 알림의 탭
    return { variant: t.sogamLastVariant, fg };
}
function kstDate(now = new Date()) { return new Date(now.getTime() + 9 * 3600e3).toISOString().slice(0, 10); }
async function bumpAbStats(now, counts) {
    const inc = admin.firestore.FieldValue.increment;
    const day = {};
    for (const [v, c] of Object.entries(counts)) {
        const o = {};
        if (c.sent) o.sent = inc(c.sent);
        if (c.tap) o.tap = inc(c.tap);
        if (Object.keys(o).length) day[v] = o;
    }
    if (!Object.keys(day).length) return;
    await kcultureDb.collection('kc_push_stats').doc('sogam_ab').set({ days: { [kstDate(now)]: day }, updatedAt: new Date() }, { merge: true });
}

const SLOT_HOURS = [9, 20]; // 수신자 현지 시각(24h)
const DEFAULT_TZ_BY_LANG = {
    ko: 'Asia/Seoul', ja: 'Asia/Tokyo', 'zh-CN': 'Asia/Shanghai', vi: 'Asia/Ho_Chi_Minh', id: 'Asia/Jakarta',
    ar: 'Asia/Riyadh', ru: 'Europe/Moscow', de: 'Europe/Berlin', fr: 'Europe/Paris', es: 'Europe/Madrid',
    'pt-BR': 'America/Sao_Paulo', en: 'UTC',
};

// IANA tz 기준 현지 {hour, date}. 잘못된 tz 문자열이면 null.
function localParts(tz, now = new Date()) {
    try {
        const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hour: '2-digit', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit' });
        const p = Object.fromEntries(f.formatToParts(now).map((x) => [x.type, x.value]));
        return { hour: Number(p.hour) % 24, date: `${p.year}-${p.month}-${p.day}` };
    } catch { return null; }
}

// 후보 글(7일 이내) — ① 페르소나 계정 글(authorUid in 14 — Firestore `in` 상한 30) ② Dari 리뷰(curator==true).
// where 단일 조건 + 메모리 필터·정렬(복합 인덱스 회피). 페르소나 글은 자동 게시분(sogamAuto)과 직접 게시분을 모두 포함한다.
async function loadCandidates(nowMs = Date.now()) {
    const toRow = (d) => { const x = d.data(); return { id: d.id, ...x, createdMs: x.createdAt?.toDate?.()?.getTime?.() || 0 }; };
    const byId = new Map();
    const uids = await personaUids();
    if (uids.length) {
        const s = await kcultureDb.collection('posts').where('authorUid', 'in', uids).limit(200).get();
        s.docs.forEach((d) => byId.set(d.id, toRow(d)));
    }
    const c = await kcultureDb.collection('posts').where('curator', '==', true).limit(120).get();
    c.docs.forEach((d) => byId.set(d.id, toRow(d)));
    // ③ 실사용자 리뷰 — 최근 7일 posts(단일 필드 범위 쿼리, 자동 인덱스). 페르소나·Dari는 위에서 이미 담겼으므로
    //   여기서 새로 들어오는 글 중 작성자가 페르소나가 아니고 curator가 아닌 것만 real 표시. 알림 문구가
    //   "「{작품}」의 리뷰"라 작품 태그(titleId) 없는 자유글은 제외.
    const since = admin.firestore.Timestamp.fromMillis(nowMs - FRESH_MS);
    const personaSet = new Set(uids);
    const u = await kcultureDb.collection('posts').where('createdAt', '>=', since).limit(300).get();
    u.docs.forEach((d) => {
        if (byId.has(d.id)) return;
        const r = toRow(d);
        if (r.curator || personaSet.has(r.authorUid) || !r.titleId) return;
        byId.set(d.id, { ...r, real: true });
    });
    return [...byId.values()]
        .filter((r) => r.createdMs && nowMs - r.createdMs <= FRESH_MS)
        .sort((a, b) => b.createdMs - a.createdMs);
}
// 하위 호환(테스트·다른 모듈 참조용) — 종전 이름
const loadRecentSogam = loadCandidates;

// 실사용자 리뷰 우선 → 페르소나·Dari. 각 단계 안에서 같은 언어 우선 → 랜덤, 풀: 24h → 7일.
// exclude(이 기기에 이미 보낸 postId)는 제외. 없으면 null(그 슬롯은 안 보냄).
function pickFrom(rows, lang, nowMs, rnd, exclude) {
    const fresh = rows.filter((r) => nowMs - r.createdMs <= FRESH_MS && !exclude.has(r.id));
    const day = fresh.filter((r) => nowMs - r.createdMs <= 24 * 3600e3);
    const pools = [day.filter((r) => r.lang === lang), day, fresh.filter((r) => r.lang === lang), fresh];
    for (const p of pools) if (p.length) return p[Math.floor(rnd() * p.length)];
    return null;
}
function pickPost(rows, lang, nowMs, rnd = Math.random, exclude = new Set()) {
    return pickFrom(rows.filter((r) => r.real), lang, nowMs, rnd, exclude)
        || pickFrom(rows.filter((r) => !r.real), lang, nowMs, rnd, exclude);
}

// 작품명 — 수신자 언어 제목(titles/{id}.searchTitle[lang]) → 원제(meta.original_title / post.titleOriginal) → 영문(post.titleName).
// 한국어 수신자에게는 원제(한국어)가, 다른 언어 수신자에게는 그 언어 공식 제목이 간다(2026-09-04 사용자 결정 — "원제가 좋겠어").
// titles 문서는 실행당 작품별 1회만 읽어 캐시.
async function titleFor(post, lang, cache) {
    const key = `${post.media || 'tv'}/${post.titleId}`;
    if (!cache.has(key)) {
        let doc = null;
        try { const s = await kcultureDb.collection('titles').doc(String(post.titleId)).get(); doc = s.exists ? s.data() : null; } catch { doc = null; }
        cache.set(key, doc);
    }
    const doc = cache.get(key);
    const byLang = doc?.searchTitle && typeof doc.searchTitle === 'object' ? doc.searchTitle[lang] : null;
    return byLang || doc?.meta?.original_title || post.titleOriginal || post.titleName || '';
}

// 알림 구성(2026-09-04 사용자 확정): 제목 = 드라마 제목(수신자 언어) · 본문 = 현지어 문장 "{name}님이 「{title}」의 리뷰를 남기셨습니다."
// 리뷰(소감)의 제목·본문 텍스트는 싣지 않는다 — 원문 언어가 수신자와 다를 수 있고, 내용은 탭 후 앱에서(AI 번역) 읽는다.
async function buildTitleBody(post, lang, cache, variant = 'a') {
    const key = variant === 'b' ? 'sogam_new_b' : 'sogam_new';
    const tpl = (TEXTS[lang] && TEXTS[lang][key]) || TEXTS[FALLBACK][key] || TEXTS[FALLBACK].sogam_new;
    const titleName = await titleFor(post, lang, cache);
    const title = titleName || (post.titleName || '');
    const body = tpl.replaceAll('{name}', post.authorName || 'Dari').replaceAll('{title}', titleName);
    return { title, body };
}

async function runSogamPushHourly(now = new Date(), { dryRun = false } = {}) {
    if (!kcultureDb || !kcultureApp) return { skipped: 'no-db' };
    if (!(await getPushFlags()).sogamEnabled) return { skipped: 'disabled(config/kc_push.sogamEnabled)' }; // 킬스위치 — 검증 후 켠다
    const snap = await kcultureDb.collectionGroup('pushTokens').get();
    if (snap.empty) return { skipped: 'no-tokens' };
    // 문구 비교 — 직전 발송에 대한 탭 수거(새 글이 없어 발송을 건너뛰는 시간에도 수거한다)
    const ab = { a: { sent: 0, tap: 0 }, b: { sent: 0, tap: 0 } };
    const tapMarks = [];
    for (const d of snap.docs) {
        const hit = tapOfLastSogam(d.data() || {});
        if (hit && ab[hit.variant]) { ab[hit.variant].tap++; tapMarks.push([d.ref, hit.fg]); }
    }
    if (!dryRun && tapMarks.length) {
        await Promise.all(tapMarks.map(([ref, fg]) => ref.set({ sogamTapSeen: fg }, { merge: true }).catch(() => {})));
        await bumpAbStats(now, ab).catch((e) => console.warn('[SogamPush/KC] ab stats fail:', e.message));
    }
    const rows = await loadCandidates(now.getTime());
    if (!rows.length) return { skipped: 'no-fresh-posts(7d)', abTap: { a: ab.a.tap, b: ab.b.tap } }; // 7일 내 새 글 없음 — 이 슬롯은 보내지 않는다

    const messages = []; const refs = []; const marks = []; const postIds = []; const variants = []; const titles = [];
    const titleCache = new Map(); // titles/{id} 문서 — 작품별 1회 read
    let candidates = 0, dup = 0, off = 0, optout = 0, exhausted = 0;
    for (const d of snap.docs) {
        const t = d.data() || {};
        if (t.sogam === false) { optout++; continue; }
        const lang = resolveLang(t.lang);
        const lp = localParts(t.tz || DEFAULT_TZ_BY_LANG[lang] || 'UTC', now);
        if (!lp || !SLOT_HOURS.includes(lp.hour)) { off++; continue; }
        const slotKey = `${lp.date}-${String(lp.hour).padStart(2, '0')}`;
        if (t.sogamLastSlot === slotKey) { dup++; continue; }
        candidates++;
        const sentBefore = new Set(Array.isArray(t.sogamSent) ? t.sogamSent : []);
        const post = pickPost(rows, lang, now.getTime(), Math.random, sentBefore);
        if (!post) { exhausted++; continue; } // 이 기기엔 7일 내 글을 전부 보냈다 — 재탕하지 않음
        const variant = abVariant(d.id);
        const { title, body } = await buildTitleBody(post, lang, titleCache, variant);
        messages.push(buildTokenMessage(d, {
            title, body,
            data: { kind: 'sogam_new', url: `/#/community/post/${post.id}`, postId: post.id, variant },
            imageUrl: post.posterPath ? `https://image.tmdb.org/t/p/w342${post.posterPath}` : null,
        }));
        refs.push(d.ref); marks.push(slotKey); postIds.push({ id: post.id, prev: [...sentBefore] }); variants.push(variant); titles.push(String(title).slice(0, 80));
    }
    const abWould = { a: variants.filter((v) => v === 'a').length, b: variants.filter((v) => v === 'b').length };
    if (!messages.length) return { candidates, sent: 0, dup, off, optout, exhausted, pool: rows.length, abTap: { a: ab.a.tap, b: ab.b.tap } };
    if (dryRun) return { dryRun: true, candidates, would: messages.length, abWould, dup, off, optout, exhausted, pool: rows.length, abTap: { a: ab.a.tap, b: ab.b.tap } };

    let sent = 0, pruned = 0;
    for (let i = 0; i < messages.length; i += 500) {
        const res = await admin.messaging(kcultureApp).sendEach(messages.slice(i, i + 500));
        sent += res.successCount;
        pruned += await pruneDeadTokens(res, refs.slice(i, i + 500));
        const writes = [];
        res.responses.forEach((r, j) => {
            if (!r.success) return;
            const k = i + j;
            const sentList = [...postIds[k].prev, postIds[k].id].slice(-SENT_KEEP);
            ab[variants[k]].sent++;
            writes.push(refs[k].set({ sogamLastSlot: marks[k], sogamLastAt: new Date(), sogamSent: sentList, sogamLastVariant: variants[k], sogamLastTitle: titles[k] }, { merge: true }).catch(() => {}));
        });
        await Promise.all(writes);
    }
    await bumpAbStats(now, { a: { sent: ab.a.sent }, b: { sent: ab.b.sent } }).catch((e) => console.warn('[SogamPush/KC] ab stats fail:', e.message));
    console.log(`[SogamPush/KC] ab sent a=${ab.a.sent} b=${ab.b.sent} tap a=${ab.a.tap} b=${ab.b.tap} pool=${rows.length} real=${rows.filter((r) => r.real).length} candidates=${candidates} sent=${sent}/${messages.length} pruned=${pruned} dup=${dup} off=${off} optout=${optout} exhausted=${exhausted}`);
    return { candidates, sent, total: messages.length, pruned, dup, off, optout, exhausted, pool: rows.length, ab };
}

module.exports = { abVariant, tapOfLastSogam, runSogamPushHourly, loadCandidates, loadRecentSogam, personaUids, SLOT_HOURS, DEFAULT_TZ_BY_LANG, localParts, pickPost, titleFor, buildTitleBody, FRESH_MS };
