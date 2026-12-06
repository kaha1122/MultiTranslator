// ── 카하(Kaha) 개인 AI 비서 앱 중계 라우트 (2026-12-06 신설, additive) ─────────────
// 앱 저장소: kaha1122/kaha (안드로이드 APK, 개인용). 이 라우트는 Gemini 키를 앱 밖에 두기 위한
// 얇은 중계다. 도구 실행(일정·알림·쇼핑 등)은 전부 폰에서 하고, 서버는 대화 내용을 저장하지 않는다.
//
//   GET  /api/kaha/ping    — 접속 확인(설정 화면의 "연결 테스트")
//   POST /api/kaha/chat    — Gemini generateContent 중계(함수 호출 포함). 대화 이력은 앱이 들고 온다.
//   POST /api/kaha/search  — 구글 검색 연동(grounding) 1회 호출. 함수 호출과 한 요청에 섞지 않으려고 분리.
//   POST /api/kaha/places  — 구글 지도 연동(Grounding with Google Maps) 1회 호출 → 장소 목록(이름·주소·평점·지도 주소).
//
// 인증: 헤더 x-kaha-token === Render env KAHA_TOKEN (timing-safe). env 미설정이면 503(fail-closed)
//   — 토큰을 등록하기 전에는 누구도 이 경로로 Gemini 과금을 일으킬 수 없다.
// 모델: Render env KAHA_MODEL_ID(기본 gemini-3.1-flash-lite — 이 키에서 운영 검증된 모델).
//   앱이 body.model 로 바꿔 볼 수 있다(소유자 토큰 뒤라 허용, 이름 형식만 검사).
// PronunFit·KDL 영향: 없음. 전역 PRIMARY/FALLBACK 설정과 utils/geminiCall.js 를 건드리지 않는다.
// 로그: 내용(메일·메시지 등 개인 정보가 지나간다)은 절대 찍지 않는다. 건수·모델·소요 시간만.
const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const { rateLimit } = require('../middleware/rateLimit');
const { GEMINI_API_BASE, PRIMARY_MODEL } = require('../config/gemini');

const router = express.Router();

const KAHA_DEFAULT_MODEL = process.env.KAHA_MODEL_ID || 'gemini-3.1-flash-lite';
const MODEL_NAME_RE = /^gemini-[a-z0-9.-]{1,60}$/;
const TIMEOUT_MS = 45000;
const MAX_TURNS = 200;          // contents 항목 수
const MAX_TOOLS = 64;           // 함수 선언 수
const MAX_BODY_CHARS = 600000;  // 직렬화한 요청 크기(본문을 읽힌 메일 몇 통 + 이력)
const MAX_SYSTEM_CHARS = 20000;
const RETRYABLE = new Set([429, 500, 503]);

function requireKahaToken(req, res, next) {
    const expected = process.env.KAHA_TOKEN || '';
    if (!expected) {
        console.error('[Kaha] KAHA_TOKEN not set — rejecting (fail-closed)');
        return res.status(503).json({ error: 'kaha_not_configured' });
    }
    const a = Buffer.from(String(req.headers['x-kaha-token'] || ''));
    const b = Buffer.from(expected);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
    return res.status(401).json({ error: 'unauthorized' });
}

function pickModel(requested) {
    return (typeof requested === 'string' && MODEL_NAME_RE.test(requested)) ? requested : KAHA_DEFAULT_MODEL;
}

// 키는 URL이 아니라 헤더로 보낸다(axios 오류 객체·프록시 로그에 URL이 남아도 키가 새지 않게).
async function postGemini(model, body) {
    return axios.post(`${GEMINI_API_BASE}/${model}:generateContent`, body, {
        timeout: TIMEOUT_MS,
        headers: { 'x-goog-api-key': process.env.GEMINI_API_KEY, 'Content-Type': 'application/json' },
    });
}

// 같은 모델 2회(일시 오류만) → 전역 PRIMARY 모델로 1회. 400·403 등은 다시 해도 같으므로 즉시 반환.
async function callWithFallback(model, body) {
    const plan = [model, model];
    if (PRIMARY_MODEL !== model) plan.push(PRIMARY_MODEL);
    let last;
    for (let i = 0; i < plan.length; i++) {
        if (i === 1) await new Promise((r) => setTimeout(r, 700));
        try {
            const response = await postGemini(plan[i], body);
            return { data: response.data, modelUsed: plan[i], attempts: i + 1 };
        } catch (e) {
            const status = e.response?.status;
            const retryable = !status || RETRYABLE.has(status) || e.code === 'ECONNABORTED';
            last = {
                status: status || 502,
                detail: `${status || e.code || 'network'}: ${String(e.response?.data?.error?.message || e.message).slice(0, 250)}`,
                modelUsed: plan[i],
                attempts: i + 1,
            };
            if (!retryable) break;
        }
    }
    return { error: last };
}

function badRequest(res, code) {
    return res.status(400).json({ error: code });
}

const guard = [rateLimit('kaha', { perMinute: 40, perHour: 800 }), requireKahaToken];

router.get('/api/kaha/ping', guard, (req, res) => {
    res.json({ ok: true, model: KAHA_DEFAULT_MODEL, geminiKey: !!process.env.GEMINI_API_KEY });
});

router.post('/api/kaha/chat', guard, async (req, res) => {
    if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'gemini_key_missing' });
    const b = req.body || {};
    const { contents, tools, system, temperature } = b;

    if (!Array.isArray(contents) || contents.length === 0 || contents.length > MAX_TURNS) return badRequest(res, 'bad_contents');
    for (const c of contents) {
        if (!c || (c.role !== 'user' && c.role !== 'model') || !Array.isArray(c.parts) || c.parts.length === 0) {
            return badRequest(res, 'bad_contents');
        }
    }
    if (tools !== undefined && (!Array.isArray(tools) || tools.length > MAX_TOOLS)) return badRequest(res, 'bad_tools');
    if (system !== undefined && (typeof system !== 'string' || system.length > MAX_SYSTEM_CHARS)) return badRequest(res, 'bad_system');

    // 모델이 돌려준 content(parts)는 앱이 그대로 되돌려 보낸다 — Gemini 3 계열의 thoughtSignature가
    // 함수 호출 part에 붙어 오는데, 이를 빼거나 고치면 다음 요청이 400이 된다. 서버는 parts를 손대지 않는다.
    const body = {
        contents,
        generationConfig: { temperature: (typeof temperature === 'number' && temperature >= 0 && temperature <= 2) ? temperature : 0.7 },
    };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    if (tools && tools.length) {
        body.tools = [{ functionDeclarations: tools }];
        body.toolConfig = { functionCallingConfig: { mode: 'AUTO' } };
    }
    if (JSON.stringify(body).length > MAX_BODY_CHARS) return res.status(413).json({ error: 'too_large' });

    const model = pickModel(b.model);
    const started = Date.now();
    const r = await callWithFallback(model, body);
    const ms = Date.now() - started;
    if (r.error) {
        console.error(`[Kaha] chat fail model=${r.error.modelUsed} attempts=${r.error.attempts} turns=${contents.length} ms=${ms} | ${r.error.detail}`);
        return res.status(r.error.status === 429 || r.error.status === 503 ? 503 : 502).json({ error: 'ai_failed', detail: r.error.detail });
    }
    const cand = r.data?.candidates?.[0];
    const content = cand?.content;
    if (!content || !Array.isArray(content.parts) || content.parts.length === 0) {
        const reason = cand?.finishReason || r.data?.promptFeedback?.blockReason || 'empty';
        console.warn(`[Kaha] chat empty model=${r.modelUsed} reason=${reason} ms=${ms}`);
        return res.status(502).json({ error: 'ai_empty', detail: String(reason) });
    }
    console.log(`[Kaha] chat ok model=${r.modelUsed} attempts=${r.attempts} turns=${contents.length} tools=${tools?.length || 0} ms=${ms}`);
    res.json({
        content: { role: 'model', parts: content.parts },
        finishReason: cand.finishReason || null,
        usage: r.data.usageMetadata || null,
        model: r.modelUsed,
    });
});

router.post('/api/kaha/search', guard, async (req, res) => {
    if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'gemini_key_missing' });
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!query || query.length > 500) return badRequest(res, 'bad_query');

    const body = {
        contents: [{ role: 'user', parts: [{ text: query }] }],
        tools: [{ google_search: {} }],
        systemInstruction: {
            parts: [{ text: 'Answer from the search results. Be factual and compact (under 200 words). Use the language of the question. Include concrete figures, dates and names when the results give them.' }],
        },
        generationConfig: { temperature: 0.2 },
    };
    const model = pickModel(req.body?.model);
    const started = Date.now();
    const r = await callWithFallback(model, body);
    const ms = Date.now() - started;
    if (r.error) {
        console.error(`[Kaha] search fail model=${r.error.modelUsed} ms=${ms} | ${r.error.detail}`);
        return res.status(502).json({ error: 'ai_failed', detail: r.error.detail });
    }
    const cand = r.data?.candidates?.[0];
    const text = (cand?.content?.parts || []).map((p) => p.text || '').join('').trim();
    const seen = new Set();
    const sources = [];
    for (const ch of cand?.groundingMetadata?.groundingChunks || []) {
        const uri = ch?.web?.uri;
        if (!uri || seen.has(uri)) continue;
        seen.add(uri);
        sources.push({ title: String(ch.web.title || '').slice(0, 200), uri });
        if (sources.length >= 8) break;
    }
    console.log(`[Kaha] search ok model=${r.modelUsed} sources=${sources.length} ms=${ms}`);
    res.json({ text, sources, model: r.modelUsed });
});

// ── 장소 찾기(구글 지도 연동) ────────────────────────────────────────────────
// 모델에게는 "이름 | 주소 | 평점 | 한 줄 특징" 줄만 쓰게 하고, 지도 주소·평점·리뷰 수·전화는
// 구글이 돌려준 근거(groundingChunks[].maps)에서 가져온다 — 모델이 지어낸 주소를 링크로 쓰지 않는다.
const digitsOf = (s) => (String(s || '').match(/\d+/g) || []).join(' ');
const normName = (s) => String(s || '').toLowerCase().replace(/ - google maps$/i, '').replace(/[\s·.,()\-]/g, '');

function parseMapChunk(ch) {
    const m = ch?.maps;
    if (!m || typeof m.uri !== 'string' || !/^https:\/\/(maps\.google\.com|www\.google\.com\/maps|maps\.app\.goo\.gl)\//.test(m.uri)) return null;
    const text = String(m.text || '');
    const pick = (label) => {
        const hit = new RegExp(`\\*\\*${label}:\\*\\*\\s*([^\\n]+)`).exec(text);
        return hit ? hit[1].trim() : '';
    };
    const rating = /^([\d.]+)(?:\s*\(([\d,]+)\s*reviews?\))?/.exec(pick('Rating'));
    return {
        title: String(m.title || '').replace(/ - Google Maps$/i, '').trim().slice(0, 80),
        uri: m.uri,
        address: pick('Address').slice(0, 160),
        rating: rating ? Number(rating[1]) : null,
        reviews: rating && rating[2] ? Number(rating[2].replace(/,/g, '')) : null,
        phone: pick('Phone').slice(0, 30),
    };
}

function buildPlaces(text, chunks) {
    const found = (chunks || []).map(parseMapChunk).filter(Boolean);
    const used = new Set();
    const places = [];
    for (const raw of String(text || '').split('\n')) {
        const cols = raw.split('|').map((c) => c.trim());
        if (cols.length < 2 || !cols[0]) continue;
        const [name, address = '', ratingText = '', note = ''] = cols;
        const cleanName = name.replace(/^[-*\d.\s]+/, '').slice(0, 80);
        if (!cleanName) continue;
        // 근거와 짝짓기: 이름이 같거나 포함되면, 아니면 주소의 숫자(번지·길 번호)가 같으면.
        const n = normName(cleanName);
        const d = digitsOf(address);
        let idx = found.findIndex((f, i) => !used.has(i) && n && (normName(f.title) === n || normName(f.title).includes(n) || n.includes(normName(f.title))));
        if (idx < 0 && d) idx = found.findIndex((f, i) => !used.has(i) && digitsOf(f.address) && digitsOf(f.address).split(' ').sort().join(' ') === d.split(' ').sort().join(' '));
        const g = idx >= 0 ? found[idx] : null;
        if (idx >= 0) used.add(idx);
        const rating = g?.rating ?? (Number.isFinite(parseFloat(ratingText)) ? parseFloat(ratingText) : null);
        places.push({
            name: cleanName,
            address: address.slice(0, 160),
            rating: rating != null && rating >= 0 && rating <= 5 ? rating : null,
            reviews: g?.reviews ?? null,
            phone: g?.phone || '',
            note: note.slice(0, 160),
            // 근거가 없으면 지도 검색 주소로 보낸다(모델이 쓴 주소 글자를 링크로 믿지 않는다).
            uri: g?.uri || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${cleanName} ${address}`.trim())}`,
            verified: !!g,
        });
        if (places.length >= 8) break;
    }
    return places;
}

router.post('/api/kaha/places', guard, async (req, res) => {
    if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'gemini_key_missing' });
    const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
    if (!query || query.length > 200) return badRequest(res, 'bad_query');

    const body = {
        contents: [{ role: 'user', parts: [{ text: query }] }],
        tools: [{ googleMaps: {} }],
        systemInstruction: {
            // 주의: 이 문구를 길게 고치면 근거(groundingChunks)가 통째로 빠져 온다(2026-12-07 실측 — 같은 질문에
            // 이 문구는 근거 5개, "한국어로 쓴다·머리말 금지·없으면 쓰지 않는다"를 덧붙인 문구는 0개). 고친 뒤에는
            // 실제 호출로 verified 수를 꼭 확인할 것. 형식이 어긋난 줄은 buildPlaces 가 버린다.
            parts: [{ text: '구글 지도에서 찾은 장소만 추천한다. 장소마다 한 줄: 이름 | 주소 | 평점 | 한 줄 특징. 최대 6곳. 다른 말은 쓰지 않는다.' }],
        },
        generationConfig: { temperature: 0.2 },
    };
    const model = pickModel(req.body?.model);
    const started = Date.now();
    const r = await callWithFallback(model, body);
    const ms = Date.now() - started;
    if (r.error) {
        console.error(`[Kaha] places fail model=${r.error.modelUsed} ms=${ms} | ${r.error.detail}`);
        return res.status(502).json({ error: 'ai_failed', detail: r.error.detail });
    }
    const cand = r.data?.candidates?.[0];
    const text = (cand?.content?.parts || []).map((p) => p.text || '').join('').trim();
    const places = buildPlaces(text, cand?.groundingMetadata?.groundingChunks);
    console.log(`[Kaha] places ok model=${r.modelUsed} places=${places.length} verified=${places.filter((p) => p.verified).length} ms=${ms}`);
    res.json({ places, model: r.modelUsed });
});

module.exports = router;
module.exports._test = { pickModel, callWithFallback, buildPlaces };
