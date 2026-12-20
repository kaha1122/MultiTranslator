const express = require('express');
const axios = require('axios');  // Azure TTS/STT 등 비-Gemini 호출에 사용
const fs = require('fs');
const ffmpeg = require('fluent-ffmpeg');
const multer = require('multer');
const sdk = require('microsoft-cognitiveservices-speech-sdk');
const { requireAuth } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');
const {
    buildStartPrompt, buildReplyPrompt, buildSummarizePrompt,
    buildFastReplyPrompt, buildCoachPrompt, pickPersonaKey, resolvePersona,
} = require('../utils/conversationPrompt');
const { createStash } = require('../utils/pendingStash');
const { stripAnnotations } = require('../utils/stripAnnotations');
const { callGeminiJson } = require('../utils/geminiCall');
const { resolveAzureCreds } = require('../utils/azureCreds');

const router = express.Router();

const UPLOADS_DIR = 'uploads/';
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
// fileSize 상한 — 무제한 업로드(디스크/ffmpeg DoS) 차단. 자유발화 1분 webm ≈ 1~2MB
const upload = multer({ dest: UPLOADS_DIR, limits: { fileSize: 10 * 1024 * 1024 } });

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const AZURE_KEY = process.env.AZURE_SPEECH_KEY;
const AZURE_REGION = process.env.AZURE_SPEECH_REGION;

// ── 요청 본문 정리 (2026-12-19) ───────────────────────────────────────────
// 프롬프트를 만드는 코드(conversationPrompt.js)는 try 밖에서 돌고, 배열 원소가 객체라고 믿는다.
// 모양이 다른 값(null 원소, 문자열 history 등)이 오면 예외가 나므로 여기서 미리 걸러 낸다.
// 글자 수 상한은 정상 값(문장·코칭 한 건)보다 넉넉히 큰 값 — 정상 요청은 닿지 않는다.
const MAX_HISTORY_TEXT = 2000;
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const clip = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
function sanitizeHistory(list) {
    if (!Array.isArray(list)) return [];
    return list.filter(isPlainObject).map((h) => {
        const out = { ...h, text: clip(h.text, MAX_HISTORY_TEXT) };
        if ('coachingTip' in h) out.coachingTip = clip(h.coachingTip, MAX_HISTORY_TEXT);
        return out;
    });
}
function sanitizeAvoidSituations(list) {
    if (!Array.isArray(list)) return [];
    return list.filter(isPlainObject).map((s) => ({
        ...s,
        summary: clip(s.summary, 500),
        dimensions: isPlainObject(s.dimensions) ? s.dimensions : {},
    }));
}

// ── /api/converse-tts에서 voice/style을 결정하기 위한 매핑 ────────────────
// scene/listening/scene-answer와 동일한 voice 모음을 활용하기 위해 tts.js와 동일 정의를
// 미러링한다. (tts.js export 시 하위 변경 위험이 있어 보수적으로 별도 정의)
const AZURE_TTS_VOICE_MAP = {
    'en': { voiceFemale: 'en-US-JennyNeural', voiceMale: 'en-US-GuyNeural', styles: ['chat', 'cheerful', 'sad', 'angry', 'excited', 'friendly', 'hopeful', 'empathetic'] },
    'ja': { voiceFemale: 'ja-JP-NanamiNeural', voiceMale: 'ja-JP-KeitaNeural', styles: ['chat'] },
    'zh-CN': { voiceFemale: 'zh-CN-XiaoxiaoNeural', voiceMale: 'zh-CN-YunxiNeural', styles: ['chat', 'cheerful', 'sad', 'angry', 'fearful', 'gentle', 'serious', 'friendly', 'empathetic', 'calm'] },
    'vi': { voiceFemale: 'vi-VN-HoaiMyNeural', voiceMale: 'vi-VN-NamMinhNeural', styles: [] },
    'fr': { voiceFemale: 'fr-FR-DeniseNeural', voiceMale: 'fr-FR-HenriNeural', styles: [] },
    'de': { voiceFemale: 'de-DE-KatjaNeural', voiceMale: 'de-DE-ConradNeural', styles: [] },
    'es': { voiceFemale: 'es-ES-ElviraNeural', voiceMale: 'es-ES-AlvaroNeural', styles: [] },
    'ko': { voiceFemale: 'ko-KR-SunHiNeural', voiceMale: 'ko-KR-InJoonNeural', styles: ['chat', 'cheerful', 'sad', 'angry', 'friendly'] },
    'ru': { voiceFemale: 'ru-RU-SvetlanaNeural', voiceMale: 'ru-RU-DmitryNeural', styles: [] },
    'pt-BR': { voiceFemale: 'pt-BR-FranciscaNeural', voiceMale: 'pt-BR-AntonioNeural', styles: [] },
    'ar': { voiceFemale: 'ar-SA-ZariyahNeural', voiceMale: 'ar-SA-HamedNeural', styles: [] },
    'bn': { voiceFemale: 'bn-IN-TanishaaNeural', voiceMale: 'bn-IN-BashkarNeural', styles: [] },
    'bg': { voiceFemale: 'bg-BG-KalinaNeural', voiceMale: 'bg-BG-BorislavNeural', styles: [] },
    'zh-TW': { voiceFemale: 'zh-TW-HsiaoChenNeural', voiceMale: 'zh-TW-YunJheNeural', styles: [] },
    'hr': { voiceFemale: 'hr-HR-GabrijelaNeural', voiceMale: 'hr-HR-SreckoNeural', styles: [] },
    'cs': { voiceFemale: 'cs-CZ-VlastaNeural', voiceMale: 'cs-CZ-AntoninNeural', styles: [] },
    'da': { voiceFemale: 'da-DK-ChristelNeural', voiceMale: 'da-DK-JeppeNeural', styles: [] },
    'nl': { voiceFemale: 'nl-NL-ColetteNeural', voiceMale: 'nl-NL-MaartenNeural', styles: [] },
    'et': { voiceFemale: 'et-EE-AnuNeural', voiceMale: 'et-EE-KertNeural', styles: [] },
    'fi': { voiceFemale: 'fi-FI-NooraNeural', voiceMale: 'fi-FI-HarriNeural', styles: [] },
    'el': { voiceFemale: 'el-GR-AthinaNeural', voiceMale: 'el-GR-NestorasNeural', styles: [] },
    'he': { voiceFemale: 'he-IL-HilaNeural', voiceMale: 'he-IL-AvriNeural', styles: [] },
    'hi': { voiceFemale: 'hi-IN-SwaraNeural', voiceMale: 'hi-IN-ArjunNeural', styles: [] },
    'hu': { voiceFemale: 'hu-HU-NoemiNeural', voiceMale: 'hu-HU-TamasNeural', styles: [] },
    'id': { voiceFemale: 'id-ID-GadisNeural', voiceMale: 'id-ID-ArdiNeural', styles: [] },
    'it': { voiceFemale: 'it-IT-ElsaNeural', voiceMale: 'it-IT-DiegoNeural', styles: [] },
    'lv': { voiceFemale: 'lv-LV-EveritaNeural', voiceMale: 'lv-LV-NilsNeural', styles: [] },
    'lt': { voiceFemale: 'lt-LT-OnaNeural', voiceMale: 'lt-LT-LeonasNeural', styles: [] },
    'no': { voiceFemale: 'nb-NO-PernilleNeural', voiceMale: 'nb-NO-FinnNeural', styles: [] },
    'pl': { voiceFemale: 'pl-PL-AgnieszkaNeural', voiceMale: 'pl-PL-MarekNeural', styles: [] },
    'ro': { voiceFemale: 'ro-RO-AlinaNeural', voiceMale: 'ro-RO-EmilNeural', styles: [] },
    'sr': { voiceFemale: 'sr-RS-SophieNeural', voiceMale: 'sr-RS-NicholasNeural', styles: [] },
    'sk': { voiceFemale: 'sk-SK-ViktoriaNeural', voiceMale: 'sk-SK-LukasNeural', styles: [] },
    'sl': { voiceFemale: 'sl-SI-PetraNeural', voiceMale: 'sl-SI-RokNeural', styles: [] },
    'sw': { voiceFemale: 'sw-KE-ZuriNeural', voiceMale: 'sw-KE-RafikiNeural', styles: [] },
    'sv': { voiceFemale: 'sv-SE-SofieNeural', voiceMale: 'sv-SE-MattiasNeural', styles: [] },
    'th': { voiceFemale: 'th-TH-PremwadeeNeural', voiceMale: 'th-TH-NiwatNeural', styles: [] },
    'tr': { voiceFemale: 'tr-TR-EmelNeural', voiceMale: 'tr-TR-AhmetNeural', styles: [] },
    'uk': { voiceFemale: 'uk-UA-PolinaNeural', voiceMale: 'uk-UA-OstapNeural', styles: [] },
};

// emotion → Azure style 매핑 (tts.js와 동일 — 의도적으로 미러)
const EMOTION_TO_STYLE = {
    'frustrated': 'angry', 'angry': 'angry', 'annoyed': 'angry', 'impatient': 'angry',
    'sad': 'sad', 'disappointed': 'sad', 'homesick': 'sad', 'lonely': 'sad',
    'cheerful': 'cheerful', 'excited': 'excited', 'happy': 'cheerful', 'grateful': 'cheerful',
    'relieved': 'cheerful', 'delighted': 'cheerful',
    'curious': 'friendly', 'friendly': 'friendly', 'interested': 'friendly', 'surprised': 'friendly',
    'hopeful': 'hopeful', 'optimistic': 'hopeful',
    'hesitant': 'gentle', 'shy': 'gentle', 'nervous': 'gentle', 'embarrassed': 'gentle',
    'uncertain': 'gentle', 'worried': 'gentle',
    'calm': 'calm', 'confident': 'chat',
    'apologetic': 'empathetic', 'empathetic': 'empathetic', 'sympathetic': 'empathetic', 'concerned': 'empathetic',
    'serious': 'serious',
    'urgent': 'fearful', 'fearful': 'fearful', 'panicked': 'fearful',
};

const escapeXml = (s) => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

// ── B안(slot memory): establishedFacts key 기반 병합 (순수 in-memory, DB I/O 없음) ──
// prior(클라가 carry 한 이전 누적) + next(모델이 이번 턴 반환)를 'attribute' key 로 병합.
// 핵심 방어: 구체값이 있는 슬롯을 모델이 'asked, awaiting answer' 로 되돌려도(강등)
// 무시하고 구체값 유지 → party_size: 8 같은 사실이 재질문/퇴행으로 사라지지 않음.
// 새 구체값은 갱신(사용자 정정 허용), 새 key 는 누적. prior 순서 유지 후 신규 key append.
function mergeEstablishedFacts(prior, next) {
    const parse = (f) => {
        const s = String(f);
        const idx = s.indexOf(':');
        if (idx === -1) return { key: s.trim().toLowerCase(), value: '', raw: s.trim() };
        return { key: s.slice(0, idx).trim().toLowerCase(), value: s.slice(idx + 1).trim(), raw: s.trim() };
    };
    const isPending = (v) => !v || /^asked\b/i.test(v) || /awaiting/i.test(v);
    const map = new Map();   // key -> raw string
    const order = [];
    const put = (f) => {
        if (typeof f !== 'string' || !f.trim()) return;
        const { key, value, raw } = parse(f);
        if (!key) return;
        if (!map.has(key)) { map.set(key, raw); order.push(key); return; }
        const existing = parse(map.get(key));
        const existingConcrete = !isPending(existing.value);
        const incomingConcrete = !isPending(value);
        if (incomingConcrete) map.set(key, raw);              // 새 구체값 → 갱신(정정 허용)
        else if (!existingConcrete) map.set(key, raw);        // 둘 다 pending → 최신 표현 유지
        // existingConcrete && !incomingConcrete → 강등 시도 → 무시(구체값 유지)
    };
    (Array.isArray(prior) ? prior : []).forEach(put);
    (Array.isArray(next) ? next : []).forEach(put);
    return order.map(k => map.get(k));
}

// ── 코칭 나레이션 음성 합성: 전면 비활성화 (2026-05-22) ───────────────────
// 사용자 검증 결과 ko-KR-HyunsuMultilingualNeural / en-US-AvaMultilingualNeural
// 두 케이스 모두 인용부호 안 학습언어 발음 품질이 떨어진다는 보고. 다른
// multilingual voice (Masaru/Xiaoxiao/Vivienne/Seraphina/Isidora/Macerio) 는
// 애초에 secondary locale 미명시 voice 였음.
//
// 잘못된 발음을 듣게 하는 것보다 popup 으로 텍스트만 보여주는 편이 학습상
// 안전. 학습언어 발음은 카드 모달의 본문 turn TTS (정통 Neural voice) 로 별도
// 청취 가능 — 보조 경로 존재.
//
// 모든 (sourceLang, targetLang) 조합 → null → 204 → 클라가 AITipPopup 으로
// userCoachingNarration 텍스트만 표시. userCoachingNarration 은 prompt 에서
// sourceLang 모국어로 강제 출력되므로 10 개 locale 모두 자연스럽게 표시.
//
// 부수: Azure TTS coach-tts 호출 비용 0 ($16/1M chars 절감, 비중은 작음).
function getNarrationVoice(_sourceLang, _targetLang) {
    return null;
}

// ─────────────────────────────────────────────────────────────────────────
// POST /api/converse-start
//   3-메시지(intro / firstUserTurn / firstAiReply)를 단일 LLM 호출로 생성.
//   기존 /api/scene-sentence + /api/scene-answer 의 Phase/Rules/스키마를 재활용.
// ─────────────────────────────────────────────────────────────────────────
router.post('/api/converse-start', requireAuth, rateLimit('converse-start', { perMinute: 10, perHour: 60 }), async (req, res) => {
    const { scene, category, isCustom, targetLang, sourceLang, difficulty, speechStyle, byokGeminiKey, avoidSituations, mode } = req.body || {};
    if (typeof scene === 'string' && scene.length > 500) {
        return res.status(413).json({ error: 'Scene text too long (max 500 chars)' });
    }
    if (!scene || !targetLang || !sourceLang) {
        return res.status(400).json({ error: 'Missing scene, targetLang, or sourceLang' });
    }
    const geminiKey = byokGeminiKey || GEMINI_API_KEY;
    if (!geminiKey) return res.status(500).json({ error: 'Gemini API key not configured' });

    const splitStart = mode === 'split' && splitEnabled();
    const basePrompt = buildStartPrompt({
        scene, category, isCustom: isCustom === true,
        targetLang, sourceLang, difficulty, speechStyle,
        avoidSituations: sanitizeAvoidSituations(avoidSituations),
    });
    // 새 앱에만: 이름 자리에 빈칸 표시가 나오지 않게 끝에 한 단락을 붙인다(진짜 모델 시험 2026-12-20 — 9번 중 3번 나옴).
    const prompt = splitStart ? basePrompt + START_NO_PLACEHOLDER_NOTE : basePrompt;

    // prompt size monitoring — Gemini Flash-Lite input limit 32K tokens.
    // 50KB chars ≈ 14K tokens 임계값. 추세 모니터링용 (실제 차단 X).
    if (prompt.length > 50000) {
        console.warn(`[ConverseStart] prompt size large: ${prompt.length} chars (~${Math.round(prompt.length / 3.5)} tokens) — approaching 32K input limit`);
    }

    // 2026-05-22 — callGeminiJson (3 retry + Flash fallback) 으로 교체.
    // 기존 attemptOnce inline 로직은 shared helper 로 이전됨.
    // temperature 1.3 → 1.0 (사용자 결정): BRANCH 룰(특히 BRANCH C TOPIC) 준수 ↑
    // + placeholder/언어 swap 위반 ↓. 시나리오 다양성은 Anti-Duplication 의
    // dimensions rotation 이 보완.
    const startOpts = {
        genConfig: { temperature: 1.0, topK: 64, topP: 0.95, responseMimeType: 'application/json' },
        validate: (p) => p?.intro?.text && p?.firstUserTurn?.sentence && p?.firstAiReply?.sentence,
        label: 'ConverseStart',
    };
    let result = await callGeminiJson(prompt, geminiKey, startOpts);
    if (result.error) {
        return res.status(result.status).json({ error: result.userMsg || 'Failed to generate conversation start' });
    }
    // 그래도 빈칸 표시가 남았으면 한 번만 다시 만든다. 두 번째도 그러면 첫 결과를 그대로 쓴다(오류로 만들지 않는다).
    if (splitStart && startHasPlaceholder(result.parsed)) {
        console.warn('[ConverseStart] placeholder in opener → one more try');
        const retry = await callGeminiJson(prompt, geminiKey, startOpts);
        if (!retry.error && !startHasPlaceholder(retry.parsed)) result = retry;
    }
    try {
        const parsed = result.parsed;
        // 후처리: 두 turn 의 sentence 에 stripAnnotations 적용 (보험)
        if (parsed?.firstUserTurn?.sentence) {
            parsed.firstUserTurn.sentence = stripAnnotations(parsed.firstUserTurn.sentence, targetLang);
        }
        if (parsed?.firstAiReply?.sentence) {
            parsed.firstAiReply.sentence = stripAnnotations(parsed.firstAiReply.sentence, targetLang);
        }
        // opener 가 commit 한 구체값을 슬롯 메모리 seed 로 정규화 (string[] 보장).
        // 첫 자유발화 응답이 빈 establishedFacts 로 출발해 opener 의 목적지/번호를
        // 재질문하던 회귀(2026-06-10) 차단. 모델 누락/형식오류 시 [] fallback → 현행 동작과 동일.
        parsed.establishedFacts = Array.isArray(parsed.establishedFacts)
            ? parsed.establishedFacts.filter(f => typeof f === 'string' && f.trim()).map(f => f.trim())
            : [];
        // "답 먼저" 경로를 쓰는 새 앱(mode:'split')에는 이 세션의 상대역 인물 키를 정해 준다.
        //   앱은 scenarioMeta 를 그대로 간직했다가 매 턴 되돌려 보내므로 한 세션 내내 같은 인물이 된다.
        //   키는 서버의 표에 있는 것만 통한다(conversationPrompt.js resolvePersona).
        if (mode === 'split' && splitEnabled()) {
            parsed.scenarioMeta = { ...(isPlainObject(parsed.scenarioMeta) ? parsed.scenarioMeta : {}), persona: pickPersonaKey() };
        }
        res.json(parsed);
    } catch (e) {
        console.error('[ConverseStart] Unexpected:', e.message);
        res.status(500).json({ error: 'Failed to generate conversation start' });
    }
});

// ─────────────────────────────────────────────────────────────────────────
// POST /api/converse-tts
//   Azure TTS로 음성 합성하면서 WordBoundary 이벤트로 단어별 timing 캡처.
//   응답: { audio: <base64 mp3>, words: [{word, offsetMs, durationMs}, ...] }
//   클라이언트 useTTSSyncedReveal에서 audio.currentTime과 비교하여 단어별 reveal.
// ─────────────────────────────────────────────────────────────────────────
router.post('/api/converse-tts', requireAuth, rateLimit('converse-tts', { perMinute: 60, perHour: 600 }), async (req, res) => {
    const { text, langCode, emotion, speaker, byokAzureKey, byokAzureRegion } = req.body || {};
    if (typeof text === 'string' && text.length > 600) {
        return res.status(413).json({ error: 'Text too long (max 600 chars)' });
    }
    if (!text || !langCode) return res.status(400).json({ error: 'Missing text or langCode' });

    // 키·리전은 짝으로만 고른다 — 서버 키는 서버 리전과만, 사용자 리전은 사용자 키와만(utils/azureCreds.js).
    const creds = resolveAzureCreds(byokAzureKey, byokAzureRegion, AZURE_KEY, AZURE_REGION);
    if (creds.error) return res.status(400).json({ error: creds.error });
    const azureKey = creds.key;
    const azureRegion = creds.region;
    if (!azureKey || !azureRegion) return res.status(500).json({ error: 'Azure TTS not configured' });

    const voiceInfo = AZURE_TTS_VOICE_MAP[langCode] || { voiceFemale: 'en-US-JennyNeural', voiceMale: 'en-US-GuyNeural', styles: ['chat'] };
    const voiceName = (speaker === 'male')
        ? (voiceInfo.voiceMale || voiceInfo.voiceFemale)
        : (voiceInfo.voiceFemale || voiceInfo.voiceMale);
    const supportedStyles = voiceInfo.styles || [];
    const locale = voiceName.split('-').slice(0, 2).join('-');

    // 2026-06-07: express-as(emotion 마크업) 제거 — Azure TTS는 SSML 마크업도 과금(<speak>/<voice>만 제외).
    //   짧은 FreeTalk 메시지에서 express-as 태그(~48자)가 billable 글자의 ~40%를 차지 → 중립 톤으로
    //   전환해 세션 TTS 원가 ~24% 절감. 대부분 이미 style="chat" 기본값이라 톤 체감 차이 작음.
    //   (supportedStyles/EMOTION_TO_STYLE 매핑은 추후 선택적 재도입 대비 보존)
    const escaped = escapeXml(text);
    const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${locale}'><voice xml:lang='${locale}' name='${voiceName}'>${escaped}</voice></speak>`;

    try {
        const speechConfig = sdk.SpeechConfig.fromSubscription(azureKey, azureRegion);
        speechConfig.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Audio48Khz192KBitRateMonoMp3;

        const synthesizer = new sdk.SpeechSynthesizer(speechConfig, null);

        // WordBoundary 이벤트 캡처 (Azure는 100ns ticks → ms = ticks/10000)
        const words = [];
        synthesizer.wordBoundary = (_s, e) => {
            words.push({
                word: e.text,
                offsetMs: Math.round(e.audioOffset / 10000),
                durationMs: Math.round(e.duration / 10000),
            });
        };

        const result = await new Promise((resolve, reject) => {
            synthesizer.speakSsmlAsync(
                ssml,
                r => { synthesizer.close(); resolve(r); },
                err => { synthesizer.close(); reject(err); }
            );
        });

        if (result.reason !== sdk.ResultReason.SynthesizingAudioCompleted) {
            const reasonName = sdk.ResultReason[result.reason] ?? `unknown(${result.reason})`;
            console.error('[ConverseTTS] synthesis non-completed:', reasonName);
            return res.status(502).json({ error: 'TTS synthesis failed', reason: reasonName });
        }

        const audioBase64 = Buffer.from(result.audioData).toString('base64');
        res.json({
            audio: audioBase64,
            mimeType: 'audio/mpeg',
            words,
            durationMs: words.length > 0
                ? words[words.length - 1].offsetMs + words[words.length - 1].durationMs
                : 0,
        });
    } catch (e) {
        console.error('[ConverseTTS] Error:', e?.message || e);
        res.status(500).json({ error: 'TTS failed' });
    }
});

// ─────────────────────────────────────────────────────────────────────────
// POST /api/converse-coach-tts
//   Learning Tip (모국어 코칭 + 학습언어 단어 인용) 텍스트를 단일 multilingual voice
//   로 합성. ‘...’ curly-quote segment 는 <lang xml:lang="targetLocale"> 태그로
//   wrapping 해서 multilingual voice 에 명시적 언어 hint 제공 → 영어 native-like
//   발음 + 코드스위치 자연스러움 (이전 다중 voice 방식의 transition gap/prosody
//   단절 문제 해결).
//
//   요청: { tipText, sourceLang, targetLang, byokAzureKey?, byokAzureRegion? }
//   응답:
//     - sourceLang 이 NARRATION_MULTILINGUAL_VOICE_BY_LANG 에 있음 → audio/mpeg blob
//     - 없음 (vi, ru 등) → 204 No Content (클라가 카드 모달로 fallback)
// ─────────────────────────────────────────────────────────────────────────
router.post('/api/converse-coach-tts', requireAuth, rateLimit('coach-tts', { perMinute: 10, perHour: 100 }), async (req, res) => {
    const { tipText, sourceLang, targetLang, byokAzureKey, byokAzureRegion } = req.body || {};
    if (typeof tipText === 'string' && tipText.length > 800) {
        return res.status(413).json({ error: 'Tip text too long (max 800 chars)' });
    }
    if (!tipText || !sourceLang || !targetLang) {
        return res.status(400).json({ error: 'Missing tipText, sourceLang, or targetLang' });
    }

    const narrationVoice = getNarrationVoice(sourceLang, targetLang);
    if (!narrationVoice) {
        // (sourceLang, targetLang) 조합이 매트릭스 미지원 — 음성 합성 X.
        // 클라가 AI-Tip Popup 으로 텍스트만 표시 (사용자 결정 옵션 A).
        return res.status(204).end();
    }

    // 키·리전은 짝으로만 고른다(utils/azureCreds.js).
    const creds = resolveAzureCreds(byokAzureKey, byokAzureRegion, AZURE_KEY, AZURE_REGION);
    if (creds.error) return res.status(400).json({ error: creds.error });
    const azureKey = creds.key;
    const azureRegion = creds.region;
    if (!azureKey || !azureRegion) return res.status(500).json({ error: 'Azure TTS not configured' });

    const sourceLocale = narrationVoice.split('-').slice(0, 2).join('-');
    // targetLocale 결정 (학습언어 인용 부분 <lang xml:lang> hint 용)
    const targetVoiceInfo = AZURE_TTS_VOICE_MAP[targetLang] || AZURE_TTS_VOICE_MAP['en'];
    const targetLocale = (targetVoiceInfo.voiceFemale || targetVoiceInfo.voiceMale).split('-').slice(0, 2).join('-');

    // ‘...’ curly quote 부분만 <lang xml:lang="targetLocale"> 으로 wrapping →
    // multilingual voice 가 명시 언어로 native-like 발음. 단일 voice 안에서 전환되므로
    // prosody 단절 없음.
    //
    // 속도 보정 (옵션 A 사용자 결정):
    //   - sourceLang(모국어 narration) 부분: rate +5% (살짝 빠르게 — 답답함 해소)
    //   - targetLang(학습언어 인용) 부분  : rate -10% (살짝 느리게 — 발음 학습용)
    // multilingual voice 가 target locale 을 default rate 로 빠르게 발음하던 사용자
    // 보고에 대응. ±5~15% 범위는 자연스러움 유지.
    const SOURCE_RATE = '+5%';
    const TARGET_RATE = '-10%';
    const pushSourceChunk = (text) => {
        if (!text) return '';
        return `<prosody rate='${SOURCE_RATE}'>${escapeXml(text)}</prosody>`;
    };
    const pushTargetChunk = (text) => {
        if (!text) return '';
        return `<lang xml:lang='${targetLocale}'><prosody rate='${TARGET_RATE}'>${escapeXml(text)}</prosody></lang>`;
    };

    let inner = '';
    let lastIdx = 0;
    const re = /‘([^’]+)’/g;
    let m;
    while ((m = re.exec(tipText)) !== null) {
        if (m.index > lastIdx) inner += pushSourceChunk(tipText.slice(lastIdx, m.index));
        // 인용부호 글리프 자체는 source 톤 유지 (lang 태그 밖)
        inner += pushSourceChunk('‘');
        inner += pushTargetChunk(m[1]);
        inner += pushSourceChunk('’');
        lastIdx = re.lastIndex;
    }
    if (lastIdx < tipText.length) inner += pushSourceChunk(tipText.slice(lastIdx));
    if (!inner) inner = pushSourceChunk(tipText);

    const ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='${sourceLocale}'><voice name='${narrationVoice}'>${inner}</voice></speak>`;

    try {
        const speechConfig = sdk.SpeechConfig.fromSubscription(azureKey, azureRegion);
        speechConfig.speechSynthesisOutputFormat = sdk.SpeechSynthesisOutputFormat.Audio48Khz192KBitRateMonoMp3;
        const synthesizer = new sdk.SpeechSynthesizer(speechConfig, null);
        const result = await new Promise((resolve, reject) => {
            synthesizer.speakSsmlAsync(
                ssml,
                r => { synthesizer.close(); resolve(r); },
                err => { synthesizer.close(); reject(err); }
            );
        });
        if (result.reason !== sdk.ResultReason.SynthesizingAudioCompleted) {
            const reasonName = sdk.ResultReason[result.reason] ?? `unknown(${result.reason})`;
            console.error('[ConverseCoachTTS] synthesis non-completed:', reasonName);
            return res.status(502).json({ error: 'TTS synthesis failed', reason: reasonName });
        }
        res.set('Content-Type', 'audio/mpeg');
        res.send(Buffer.from(result.audioData));
    } catch (e) {
        console.error('[ConverseCoachTTS] Error:', e?.message || e);
        res.status(500).json({ error: 'TTS failed' });
    }
});

// ─────────────────────────────────────────────────────────────────────────
// POST /api/converse-stt
//   자유 발화 → Azure STT (발음 평가 없이 텍스트만).
//   클라이언트가 webm/m4a/wav 어떤 포맷이든 보낼 수 있어, ffmpeg으로 16kHz mono PCM WAV 변환 후 SDK에 전달.
//   요청: multipart/form-data { audio: file, langCode: string }
//   응답: { transcript: string, durationMs: number }
// ─────────────────────────────────────────────────────────────────────────
// 받아쓰기 표·함수는 발음 평가(routes/analyze.js)와 같이 쓰려고 utils/azureStt.js 로 옮겼다(동작 동일).
const { STT_LOCALE: azureLangMap, recognizeFromWav } = require('../utils/azureStt');

router.post('/api/converse-stt', requireAuth, rateLimit('converse-stt', { perMinute: 30, perHour: 300 }), upload.single('audio'), async (req, res) => {
    const langCode = req.body?.langCode;
    // 키·리전은 짝으로만 고른다(utils/azureCreds.js).
    const creds = resolveAzureCreds(req.body?.byokAzureKey, req.body?.byokAzureRegion, AZURE_KEY, AZURE_REGION);
    const azureKey = creds.key;
    const azureRegion = creds.region;

    if (!req.file) return res.status(400).json({ error: 'Missing audio file' });
    if (creds.error) {
        try { fs.unlinkSync(req.file.path); } catch (e) { /* noop */ }
        return res.status(400).json({ error: creds.error });
    }
    if (!langCode) {
        try { fs.unlinkSync(req.file.path); } catch (e) { /* noop */ }
        return res.status(400).json({ error: 'Missing langCode' });
    }
    if (!azureKey || !azureRegion) {
        try { fs.unlinkSync(req.file.path); } catch (e) { /* noop */ }
        return res.status(500).json({ error: 'Azure STT not configured' });
    }

    const inputPath = req.file.path;
    const wavPath = `${inputPath}.wav`;
    const azureLocale = azureLangMap[langCode] || 'en-US';

    try {
        // ffmpeg으로 16kHz mono PCM WAV 변환 (Azure SDK 권장)
        await new Promise((resolve, reject) => {
            ffmpeg(inputPath)
                .audioCodec('pcm_s16le')
                .audioFrequency(16000)
                .audioChannels(1)
                .format('wav')
                .save(wavPath)
                .on('end', resolve)
                .on('error', reject);
        });

        const result = await recognizeFromWav(wavPath, azureLocale, azureKey, azureRegion);
        res.json({ transcript: result.transcript || '', durationMs: result.durationMs || 0 });
    } catch (e) {
        console.error('[ConverseSTT] Error:', e?.message || e);
        res.status(500).json({ error: 'STT failed', detail: e?.message });
    } finally {
        try { fs.unlinkSync(inputPath); } catch (e) { /* noop */ }
        try { fs.unlinkSync(wavPath); } catch (e) { /* noop */ }
    }
});

// ─────────────────────────────────────────────────────────────────────────
// POST /api/converse-reply
//   자유 발화 STT 결과 + 대화 컨텍스트로 (A) 의도 보정 + (B) AI 응답 단일 호출.
//   요청: { rawSttText, history, scenarioMeta, targetLang, sourceLang, difficulty, speechStyle }
//   응답: { intentText, intentWasCorrected, intentTranslation, aiReply: {...} }
// ─────────────────────────────────────────────────────────────────────────
// ── "답 먼저" 경로 (2026-12-19) ────────────────────────────────────────────
// 새 앱이 mode:'split' 을 보낼 때만 탄다. 옛 앱의 요청은 legacyReply 그대로다.
// FREETALK_SPLIT=off 로 두면 새 앱의 요청도 모두 옛 경로로 간다(비상 되돌리기 — 서버 재시작만 하면 된다).
function splitEnabled() {
    return process.env.FREETALK_SPLIT !== 'off';
}
const CONVERSE_COACH_WAIT_MS = Number(process.env.CONVERSE_COACH_WAIT_MS || 25000);
const pendingCoach = createStash();
const str = (v) => (typeof v === 'string' ? v : '');

// 대화 시작 글에 이름·값 자리의 빈칸 표시가 남았는지 (화면에 보이는 칸만 본다).
const START_NO_PLACEHOLDER_NOTE = `

---
FINAL CHECK before you answer: no placeholder marks anywhere — never 〇〇, ○○, XX, ___, [name], [friend's name] or the like. You do not know the learner's real name, so do not address the learner by name. If a character, place or thing needs a name, invent a concrete, common, realistic one.`;
const PLACEHOLDER_RE = /[〇○◯]{2,}|[×✕]{2,}|_{3,}|\bX{2,}\b|\[[^\]\n]{1,40}\]|［[^］\n]{1,40}］/;
function startHasPlaceholder(p) {
    if (!p || typeof p !== 'object') return false;
    const texts = [p.intro?.text, p.firstUserTurn?.sentence, p.firstUserTurn?.translation, p.firstAiReply?.sentence, p.firstAiReply?.translation];
    return texts.some((t) => typeof t === 'string' && PLACEHOLDER_RE.test(t));
}

// 문장부호·대소문자·띄어쓰기를 빼고 같은 말인지.
function sameWords(a, b) {
    const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '');
    return norm(a) === norm(b);
}
// 고친 문장이, 들린 문장에 없던 "배우는 언어 밖의 글자"를 새로 넣었는지 (한글 ↔ 가나만 본다).
function introducesForeignScript(raw, fixed, targetLang) {
    const lang = String(targetLang || '').toLowerCase();
    const has = (re, s) => re.test(String(s || ''));
    const HANGUL = /[\uAC00-\uD7A3\u3131-\u318E]/;
    const KANA = /[\u3040-\u30FF]/;
    if (!lang.startsWith('ko') && has(HANGUL, fixed) && !has(HANGUL, raw)) return true;
    if (!lang.startsWith('ja') && has(KANA, fixed) && !has(KANA, raw)) return true;
    return false;
}

// 옛 경로: 한 번의 호출로 말 고치기 + 답 + 코칭.
//   옛 앱의 요청, 그리고 새 경로가 쓸 수 있는 답을 못 냈을 때의 대비로 쓴다.
async function legacyReply({ rawSttText, history, scenarioMeta, targetLang, sourceLang, difficulty, speechStyle, priorFacts, geminiKey }) {
    const prompt = buildReplyPrompt({
        rawSttText, history, scenarioMeta,
        targetLang, sourceLang, difficulty, speechStyle,
        establishedFacts: priorFacts,
    });

    // 2026-05-22 — callGeminiJson (3 retry + Flash fallback) 으로 교체.
    const result = await callGeminiJson(prompt, geminiKey, {
        // 0.95 — instruction following 우선 (no-redundant-ask 등 룰 준수)
        genConfig: { temperature: 0.95, topK: 40, topP: 0.95, responseMimeType: 'application/json' },
        validate: (p) => p?.intentText && p?.aiReply?.sentence,
        label: 'ConverseReply',
    });
    if (result.error) {
        return { status: result.status, body: { error: result.userMsg || 'Failed to generate reply' } };
    }
    try {
        const parsed = result.parsed;
        // 후처리
        if (parsed?.intentText) {
            parsed.intentText = stripAnnotations(parsed.intentText, targetLang);
        }
        if (parsed?.aiReply?.sentence) {
            parsed.aiReply.sentence = stripAnnotations(parsed.aiReply.sentence, targetLang);
        }
        // B안(slot memory): establishedFacts key 기반 병합 — 구체값 강등 차단 +
        // prior 누적 보존 + 새 구체값 갱신/추가. 모델이 누락/강등/드롭해도 서버가 방어.
        if (parsed?.aiReply) {
            parsed.aiReply.establishedFacts = mergeEstablishedFacts(priorFacts, parsed.aiReply.establishedFacts);
        }
        return { status: 200, body: parsed };
    } catch (e) {
        console.error('[ConverseReply] Unexpected:', e.message);
        return { status: 500, body: { error: 'Failed to generate reply' } };
    }
}

// 새 경로: 상대역의 답만 먼저 만들어 돌려주고, 말 고치기·코칭은 동시에 시작해 뒤에서 끝낸다.
//   응답 모양은 옛 경로와 같다(앱이 같은 코드로 받는다). 다만 코칭 칸은 비어 있고 coachToken 이 붙는다 —
//   앱은 그 표로 /api/converse-coach 에서 코칭을 가져와 내 말풍선에 채운다.
async function splitReply(args, { uid, turnIndex, turnLimit }) {
    const { rawSttText, history, scenarioMeta, targetLang, sourceLang, difficulty, speechStyle, priorFacts, geminiKey } = args;
    const started = Date.now();

    // 코칭은 뒤에서 끝난다. 프롬프트 만들기·호출 어디서 틀어져도 대화(답)는 막지 않는다 → 전부 이 약속 안에서 처리.
    const coachPromise = Promise.resolve().then(() => callGeminiJson(
        buildCoachPrompt({ rawSttText, history, scenarioMeta, targetLang, sourceLang, difficulty }),
        geminiKey,
        {
            genConfig: { temperature: 0.7, topK: 40, topP: 0.95, responseMimeType: 'application/json' },
            validate: (p) => typeof p?.intentText === 'string' && p.intentText.trim().length > 0 && typeof p?.userCoachingTip === 'string',
            label: 'ConverseCoach',
        },
    )).then((r) => {
        console.log(`[ConverseCoach] ${r.error ? `failed(${r.status})` : 'ok'} ${Date.now() - started}ms`);
        if (r.error) return null;
        const p = r.parsed;
        let intentText = stripAnnotations(p.intentText, targetLang);
        // 고친 문장에 배우는 언어가 쓰지 않는 글자(한글·가나)가 새로 끼어들었으면 고친 것을 버리고 들린 그대로 둔다.
        //   (진짜 모델 시험 2026-12-20: 일본어 "あ、傘…" 를 "아, 傘…" 로 돌려준 사례)
        if (introducesForeignScript(rawSttText, intentText, targetLang)) intentText = rawSttText;
        // 앞 턴의 코칭을 글자 그대로 되풀이한 것은 보여 주지 않는다(틀린 조언이 두 번 나가는 것보다 비우는 쪽이 낫다).
        let tip = str(p.userCoachingTip);
        let narration = str(p.userCoachingNarration);
        if (tip && history.some((h) => h && h.role !== 'ai' && typeof h.coachingTip === 'string' && sameWords(h.coachingTip, tip))) {
            console.warn('[ConverseCoach] same tip as an earlier turn → dropped');
            tip = '';
            narration = '';
        }
        return {
            intentText,
            // "고침" 표시는 실제 낱말이 달라졌을 때만 — 문장부호·대소문자·띄어쓰기만 바뀐 것은 고친 것이 아니다.
            intentWasCorrected: p.intentWasCorrected === true && sameWords(rawSttText, intentText) === false,
            intentTranslation: str(p.intentTranslation),
            userCoachingTip: tip,
            userCoachingNarration: narration,
        };
    }).catch((e) => {
        console.warn('[ConverseCoach] failed:', e?.message || e);
        return null;
    });

    // 새 경로에서만 쓰는 부분이 예외를 던져도 대화가 끊기지 않게, 아래 "옛 방식으로 한 번 더"로 넘긴다.
    let persona = { key: '?' };
    let replyPrompt = '';
    let result;
    let sentence = '';
    try {
        persona = resolvePersona(scenarioMeta.persona, `${scenarioMeta.scene_summary_en || ''}|${scenarioMeta.responder_role || ''}`);
        const promptArgs = {
            rawSttText, history, scenarioMeta,
            targetLang, sourceLang, difficulty, speechStyle,
            establishedFacts: priorFacts,
            persona, turnIndex, turnLimit,
        };
        const callOpts = {
            genConfig: { temperature: 1.0, topK: 40, topP: 0.95, responseMimeType: 'application/json' },
            validate: (p) => typeof p?.sentence === 'string' && p.sentence.trim().length > 0,
            label: 'ConverseReplyFast',
        };
        replyPrompt = buildFastReplyPrompt(promptArgs);
        result = await callGeminiJson(replyPrompt, geminiKey, callOpts);
        sentence = result.error ? '' : stripAnnotations(result.parsed.sentence, targetLang);
        // 상대역이 앞에서 한 말을 글자 그대로 또 했으면 한 번만 다시 만든다(진짜 모델 시험 2026-12-20 에서 본 사례).
        const saidBefore = (s) => history.some((h) => h && h.role === 'ai' && sameWords(h.text, s));
        if (!result.error && sentence && saidBefore(sentence)) {
            console.warn('[ConverseReply] split reply repeated an earlier line → one more try');
            const retry = await callGeminiJson(buildFastReplyPrompt({ ...promptArgs, avoidLine: sentence }), geminiKey, callOpts);
            const again = retry.error ? '' : stripAnnotations(retry.parsed.sentence, targetLang);
            if (again && String(again).trim() && !saidBefore(again)) { result = retry; sentence = again; }
        }
    } catch (e) {
        result = { error: e?.message || 'split reply threw', status: 500 };
    }
    if (result.error || !sentence || !String(sentence).trim()) {
        // AI 서버가 바쁜 것(503/429)은 옛 프롬프트로 다시 해도 같다 → 그대로 알린다.
        if (result.error && (result.status === 503 || result.status === 429)) {
            return { status: result.status, body: { error: result.userMsg || 'Failed to generate reply' } };
        }
        // 새 프롬프트가 쓸 수 있는 답을 못 냈다 → 옛 방식으로 한 번 더(코칭까지 한 번에 받는다).
        console.warn(`[ConverseReply] split reply unusable (${result.error ? `${result.status}: ${result.error}` : 'empty sentence'}) → legacy`);
        return legacyReply(args);
    }
    const p = result.parsed;
    const aiReply = {
        selected_emotion: str(p.selected_emotion),
        interaction_type: '',
        sentence,
        translation: str(p.translation),
        pronunciation: str(p.pronunciation),
        scene_hint: str(p.scene_hint),
        learning_tip: str(p.learning_tip),
        establishedFacts: mergeEstablishedFacts(priorFacts, p.establishedFacts),
    };
    console.log(`[ConverseReply] split ok ${Date.now() - started}ms model=${result.modelUsed} attempts=${result.attempts} turn=${turnIndex ?? '?'}/${turnLimit ?? '?'} persona=${persona.key} promptChars=${replyPrompt.length}`);
    return {
        status: 200,
        body: {
            // 말 고치기 결과는 코칭과 같이 뒤에 온다 — 그때까지는 들린 그대로 둔다.
            intentText: rawSttText,
            intentWasCorrected: false,
            intentTranslation: '',
            userCoachingTip: '',
            userCoachingNarration: '',
            aiReply,
            coachToken: pendingCoach.put(uid, coachPromise),
            replyMode: 'split',
        },
    };
}

router.post('/api/converse-reply', requireAuth, rateLimit('converse-reply', { perMinute: 20, perHour: 200 }), async (req, res) => {
    const {
        rawSttText, history, scenarioMeta,
        targetLang, sourceLang, difficulty, speechStyle,
        establishedFacts,
        byokGeminiKey,
        mode, turnIndex, turnLimit,
    } = req.body || {};
    if (!rawSttText || !targetLang || !sourceLang) {
        return res.status(400).json({ error: 'Missing rawSttText, targetLang, or sourceLang' });
    }
    if (typeof rawSttText !== 'string') {
        return res.status(400).json({ error: 'rawSttText must be a string' });
    }
    if (rawSttText.length > 1000) {
        return res.status(413).json({ error: 'Utterance too long (max 1000 chars)' });
    }
    const geminiKey = byokGeminiKey || GEMINI_API_KEY;
    if (!geminiKey) return res.status(500).json({ error: 'Gemini API key not configured' });

    // B안(slot memory): 클라가 carry 한 누적 facts. 배열 아닌 입력은 [] 로 정규화.
    const priorFacts = Array.isArray(establishedFacts)
        ? establishedFacts.filter(f => typeof f === 'string' && f.trim())
        : [];

    const args = {
        rawSttText, history: sanitizeHistory(history), scenarioMeta: isPlainObject(scenarioMeta) ? scenarioMeta : {},
        targetLang, sourceLang, difficulty, speechStyle,
        priorFacts, geminiKey,
    };
    const out = (mode === 'split' && splitEnabled())
        ? await splitReply(args, { uid: req.uid, turnIndex, turnLimit })
        : await legacyReply(args);
    res.status(out.status).json(out.body);
});

// ─────────────────────────────────────────────────────────────────────────
// POST /api/converse-coach
//   "답 먼저" 경로에서 뒤에 끝나는 말 고치기·코칭을 찾아간다.
//   요청: { token }  (converse-reply 응답의 coachToken)
//   응답: { ready: true, intentText, intentWasCorrected, intentTranslation, userCoachingTip, userCoachingNarration }
//         { ready: false }  — 코칭을 못 만들었거나 아직 안 끝남(앱은 들린 그대로 둔다)
// ─────────────────────────────────────────────────────────────────────────
router.post('/api/converse-coach', requireAuth, rateLimit('converse-coach', { perMinute: 30, perHour: 300 }), async (req, res) => {
    const pending = pendingCoach.get(req.body?.token, req.uid);
    if (!pending) return res.status(404).json({ error: 'coach_not_found' });
    const coach = await pendingCoach.wait(pending, CONVERSE_COACH_WAIT_MS, null);
    if (!coach) return res.json({ ready: false });
    res.json({ ready: true, ...coach });
});

// ─────────────────────────────────────────────────────────────────────────
// POST /api/converse-summarize
//   세션 종료 시 1회 호출. 전체 history에서 핵심 표현 3~5개 추출.
//   응답: { keyPhrases: [{phrase, translation, why_useful, source_role, pronunciation}] }
// ─────────────────────────────────────────────────────────────────────────
router.post('/api/converse-summarize', requireAuth, rateLimit('converse-summarize', { perMinute: 6, perHour: 60 }), async (req, res) => {
    const {
        history, scenarioMeta,
        targetLang, sourceLang, difficulty,
        byokGeminiKey,
    } = req.body || {};
    const cleanHistory = sanitizeHistory(history);
    if (cleanHistory.length === 0) {
        return res.status(400).json({ error: 'Missing or empty history' });
    }
    if (!targetLang || !sourceLang) {
        return res.status(400).json({ error: 'Missing targetLang or sourceLang' });
    }
    const geminiKey = byokGeminiKey || GEMINI_API_KEY;
    if (!geminiKey) return res.status(500).json({ error: 'Gemini API key not configured' });

    const prompt = buildSummarizePrompt({
        history: cleanHistory, scenarioMeta: isPlainObject(scenarioMeta) ? scenarioMeta : {},
        targetLang, sourceLang, difficulty,
    });

    const result = await callGeminiJson(prompt, geminiKey, {
        genConfig: { temperature: 0.7, topK: 40, topP: 0.95, responseMimeType: 'application/json' },
        validate: (p) => Array.isArray(p?.keyPhrases) && p.keyPhrases.length > 0,
        label: 'ConverseSummarize',
    });
    if (result.error) {
        return res.status(result.status).json({ error: result.userMsg || 'Failed to summarize' });
    }
    const parsed = result.parsed;

    // 후처리: 각 phrase에 stripAnnotations 적용
    parsed.keyPhrases = parsed.keyPhrases
        .filter(p => p && typeof p.phrase === 'string' && p.phrase.trim().length > 0)
        .map(p => ({
            phrase: stripAnnotations(p.phrase, targetLang),
            translation: p.translation || '',
            why_useful: p.why_useful || '',
            source_role: p.source_role === 'partner' ? 'partner' : 'learner',
            pronunciation: p.pronunciation || '',
        }));

    if (parsed.keyPhrases.length === 0) {
        return res.status(502).json({ error: 'No key phrases extracted' });
    }

    res.json(parsed);
});

module.exports = router;
