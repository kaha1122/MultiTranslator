// 발음 평가를 어떤 방식으로 할지 고르고, Azure 발음 평가가 없는 언어는 "받아쓰기 일치도"로 점수를 낸다.
//
// 왜 필요한가(2026-12-19 점검):
//   예전 표에는 12개 언어만 있었고 나머지는 전부 en-US 로 채점했다. 터키어 문장을 영어 발음 기준으로
//   채점하니 점수가 아무 뜻이 없었다. Azure 발음 평가가 되는 언어는 그 로캘로 보내고(아래 ASSESS_LOCALE),
//   발음 평가가 아예 없는 언어는 그 언어 받아쓰기 결과를 기준 문장과 단어 단위로 견줘 점수를 낸다.
//
// 지원 목록 출처: Azure Speech "Language support › Pronunciation assessment" 표(2026-12-17 판).
//   목록이 늘면 RECOG_ONLY_LOCALE 에서 ASSESS_LOCALE 로 옮기기만 하면 된다.

const { STT_LOCALE } = require('./azureStt');

// Azure 발음 평가가 되는 앱 언어 → 로캘
const ASSESS_LOCALE = {
    'en': 'en-US', 'ja': 'ja-JP', 'zh': 'zh-CN', 'zh-CN': 'zh-CN', 'zh-TW': 'zh-TW',
    'ko': 'ko-KR', 'es': 'es-ES', 'fr': 'fr-FR', 'de': 'de-DE', 'ru': 'ru-RU',
    'pt-BR': 'pt-BR', 'pt': 'pt-BR',
    // 2026-12-19 추가 — 전에는 en-US 로 채점되던 언어
    'vi': 'vi-VN', 'ar': 'ar-SA', 'da': 'da-DK', 'nl': 'nl-NL', 'fi': 'fi-FI',
    'hi': 'hi-IN', 'it': 'it-IT', 'no': 'nb-NO', 'pl': 'pl-PL', 'sv': 'sv-SE', 'th': 'th-TH',
};

// 발음 평가는 없고 받아쓰기만 되는 앱 언어(모두 띄어 쓰는 언어)
const RECOG_ONLY = ['bn', 'bg', 'hr', 'cs', 'et', 'el', 'he', 'hu', 'id', 'lv', 'lt', 'ro', 'sr', 'sk', 'sl', 'sw', 'tr', 'uk'];
const RECOG_ONLY_LOCALE = Object.fromEntries(RECOG_ONLY.map((c) => [c, STT_LOCALE[c]]));

/**
 * 언어 코드 → 채점 방식.
 *   { mode: 'assess', locale }        Azure 발음 평가
 *   { mode: 'recognition', locale }   받아쓰기 일치도
 *   { mode: 'assess', locale: 'en-US', guessed: true }  모르는 코드(예전 동작 유지)
 * PRON_RECOG_FALLBACK=off 이면 받아쓰기 방식 대신 예전처럼 en-US 로 보낸다(비상 되돌리기).
 */
function pronPlan(langCode) {
    const code = typeof langCode === 'string' ? langCode.trim() : '';
    const base = code.split('-')[0];
    const assess = ASSESS_LOCALE[code] || ASSESS_LOCALE[base];
    if (assess) return { mode: 'assess', locale: assess };
    const recog = RECOG_ONLY_LOCALE[code] || RECOG_ONLY_LOCALE[base];
    if (recog && process.env.PRON_RECOG_FALLBACK !== 'off') return { mode: 'recognition', locale: recog };
    return { mode: 'assess', locale: 'en-US', guessed: true };
}

// ── 글 다듬기 ────────────────────────────────────────────────────────────
// 세르비아어: 받아쓰기는 키릴 문자로 나오고 교재 문장은 라틴 문자일 수 있어 견주기 전에 라틴으로 맞춘다.
const SR_CYR_TO_LAT = {
    'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'ђ': 'đ', 'е': 'e', 'ж': 'ž', 'з': 'z', 'и': 'i',
    'ј': 'j', 'к': 'k', 'л': 'l', 'љ': 'lj', 'м': 'm', 'н': 'n', 'њ': 'nj', 'о': 'o', 'п': 'p', 'р': 'r',
    'с': 's', 'т': 't', 'ћ': 'ć', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'c', 'ч': 'č', 'џ': 'dž', 'ш': 'š',
};
const srToLatin = (s) => s.replace(/[\u0400-\u04ff]/g, (ch) => SR_CYR_TO_LAT[ch] ?? ch);

// 단어 안에서 지워야 하는 기호(붙임 기호) — 우크라이나어 п'ять 같은 낱말이 둘로 쪼개지지 않게.
const INWORD_MARKS = /['’ʼ`´‘]/g;
// 낱말 사이를 가르는 것: 공백과 줄표·빗금
const WORD_BREAK = /[\s\u00a0\-–—/]+/;

function normWord(raw, locale) {
    let x = String(raw || '').normalize('NFC');
    try { x = x.toLocaleLowerCase(locale); } catch { x = x.toLowerCase(); }
    if (locale && locale.startsWith('he')) x = x.replace(/[\u0591-\u05c7]/g, ''); // 히브리어 모음 부호
    if (locale && locale.startsWith('sr')) x = srToLatin(x);
    x = x.replace(INWORD_MARKS, '');
    x = x.replace(/[^\p{L}\p{N}\p{M}]+/gu, '');
    return x;
}

/** 문장 → [{ word(보여 줄 모양), norm(견줄 모양) }] */
function splitWords(text, locale) {
    const out = [];
    for (const chunk of String(text || '').split(WORD_BREAK)) {
        const norm = normWord(chunk, locale);
        if (!norm) continue;
        // 보여 줄 모양: 앞뒤 문장 부호만 뗀다.
        const word = chunk.normalize('NFC').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}\p{M}]+$/gu, '') || chunk;
        out.push({ word, norm });
    }
    return out;
}

// 글자 단위 편집 거리(코드 포인트 기준)
function editDistance(a, b) {
    const x = Array.from(a);
    const y = Array.from(b);
    if (!x.length) return y.length;
    if (!y.length) return x.length;
    let prev = Array.from({ length: y.length + 1 }, (_, i) => i);
    for (let i = 1; i <= x.length; i++) {
        const cur = [i];
        for (let j = 1; j <= y.length; j++) {
            cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
        }
        prev = cur;
    }
    return prev[y.length];
}
function similarity(a, b) {
    const len = Math.max(Array.from(a).length, Array.from(b).length);
    return len ? 1 - editDistance(a, b) / len : 1;
}

/**
 * 기준 낱말 줄과 들린 낱말 줄을 맞춘다(낱말 단위 편집 거리).
 * 돌려주는 값: 기준 낱말마다 { hyp: 맞춰진 들린 낱말 | null }
 */
function align(ref, hyp) {
    const n = ref.length;
    const m = hyp.length;
    const cost = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = 1; i <= n; i++) cost[i][0] = i;
    for (let j = 1; j <= m; j++) cost[0][j] = j;
    for (let i = 1; i <= n; i++) {
        for (let j = 1; j <= m; j++) {
            const same = ref[i - 1] === hyp[j - 1];
            cost[i][j] = Math.min(
                cost[i - 1][j - 1] + (same ? 0 : 1), // 같음 / 바뀜
                cost[i - 1][j] + 1,                  // 기준 낱말이 빠짐
                cost[i][j - 1] + 1,                  // 들린 낱말이 더 있음
            );
        }
    }
    const pairs = new Array(n).fill(null);
    let i = n;
    let j = m;
    while (i > 0) {
        if (j > 0 && cost[i][j] === cost[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1)) {
            pairs[i - 1] = hyp[j - 1];
            i--; j--;
        } else if (cost[i][j] === cost[i - 1][j] + 1) {
            i--;
        } else {
            j--;
        }
    }
    return pairs;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * 받아쓰기 결과로 점수 내기.
 *   heard = { transcript, lexical?, confidence? }  (utils/azureStt.js recognizeFromWav 의 detailed 결과)
 *
 * 낱말 점수
 *   그대로 들림            75 + 25 × 확신도   (확신도를 모르면 0.8 로 봄 → 95)
 *   비슷하게 들림(7할 이상)  60~74             → 노랑
 *   다르게 들림            0~59              → 빨강, 'Mispronunciation'
 *   안 들림                0                 → 'Omission'
 * 종합 = 낱말 점수 평균. 음소·유창성·운율은 이 방식으로 알 수 없다.
 *   fluencyScore·prosodyScore 는 옛 화면이 0 을 그리지 않도록 종합 점수와 같은 값을 넣어 두고,
 *   새 화면은 mode === 'recognition' 을 보고 두 칸을 숨긴다.
 */
function scoreByRecognition(referenceText, heard, locale) {
    const ref = splitWords(referenceText, locale);
    if (!ref.length) {
        const err = new Error('reference has no words');
        err.status = 400;
        throw err;
    }
    const transcript = String(heard?.transcript || '').trim();
    const conf = typeof heard?.confidence === 'number' ? clamp(heard.confidence, 0, 1) : 0.8;
    const matchedScore = Math.round(75 + 25 * conf);

    // 들린 글은 두 모양이 있다(보이는 글 / 숫자를 풀어 쓴 원형). 기준 문장과 더 잘 맞는 쪽을 쓴다.
    const refNorm = ref.map((w) => w.norm);
    const candidates = [transcript, String(heard?.lexical || '').trim()].filter(Boolean);
    let best = null;
    for (const cand of candidates) {
        const hyp = splitWords(cand, locale).map((w) => w.norm);
        const pairs = align(refNorm, hyp);
        const hits = pairs.reduce((acc, h, idx) => acc + (h === refNorm[idx] ? 1 : 0), 0);
        if (!best || hits > best.hits) best = { pairs, hits };
    }
    const pairs = best ? best.pairs : new Array(ref.length).fill(null);

    const words = ref.map((w, idx) => {
        const h = pairs[idx];
        if (h == null) return { word: w.word, accuracyScore: 0, errorType: 'Omission', phonemes: [] };
        if (h === w.norm) return { word: w.word, accuracyScore: matchedScore, errorType: 'None', phonemes: [] };
        const sim = similarity(w.norm, h);
        const score = sim >= 0.7
            ? Math.round(60 + ((sim - 0.7) / 0.3) * 14)
            : Math.round((sim / 0.7) * 59);
        return {
            word: w.word,
            accuracyScore: clamp(score, 0, 74),
            errorType: sim >= 0.7 ? 'None' : 'Mispronunciation',
            phonemes: [],
        };
    });

    const overall = Math.round(words.reduce((a, w) => a + w.accuracyScore, 0) / words.length);
    const said = words.filter((w) => w.errorType !== 'Omission').length;
    return {
        mode: 'recognition',
        recognizedText: transcript.slice(0, 1000),
        pronunciationScore: overall,
        accuracyScore: overall,
        fluencyScore: overall,
        completenessScore: Math.round((said / words.length) * 100),
        prosodyScore: overall,
        words,
    };
}

module.exports = { ASSESS_LOCALE, RECOG_ONLY_LOCALE, pronPlan, splitWords, scoreByRecognition };
