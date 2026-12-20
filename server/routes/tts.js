const express = require('express');
const axios = require('axios');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');
const ttsCache = require('../utils/ttsCache');
const ttsDurable = require('../utils/ttsDurableCache');
const { recordTtsUsage } = require('../utils/ttsUsage');
const { resolveAzureCreds } = require('../utils/azureCreds');

const router = express.Router();

const AZURE_KEY = process.env.AZURE_SPEECH_KEY;
const AZURE_REGION = process.env.AZURE_SPEECH_REGION;

// 각 언어별 Azure Neural voice 매핑
// voiceFemale: 기본 voice (단일 voice 경로의 기본값, dialogue turns의 speaker A 기본)
// voiceMale: dialogue turns의 speaker B 기본 — 남녀 대화 구분용
// 하위호환: legacy `voice` 필드를 읽는 곳이 있을 수 있어 voiceFemale 별칭으로 voice도 유지
const AZURE_TTS_VOICE_MAP = {
    // 기존 10개 언어
    'en':    { voiceFemale: 'en-US-JennyNeural',      voiceMale: 'en-US-GuyNeural',        styles: ['chat','cheerful','sad','angry','excited','friendly','hopeful','empathetic'] },
    'ja':    { voiceFemale: 'ja-JP-NanamiNeural',      voiceMale: 'ja-JP-KeitaNeural',      styles: ['chat'] },
    'zh-CN': { voiceFemale: 'zh-CN-XiaoxiaoNeural',    voiceMale: 'zh-CN-YunxiNeural',      styles: ['chat','cheerful','sad','angry','fearful','gentle','serious','friendly','empathetic','calm'] },
    'vi':    { voiceFemale: 'vi-VN-HoaiMyNeural',       voiceMale: 'vi-VN-NamMinhNeural',    styles: [] },
    'fr':    { voiceFemale: 'fr-FR-DeniseNeural',       voiceMale: 'fr-FR-HenriNeural',      styles: [] },
    'de':    { voiceFemale: 'de-DE-KatjaNeural',        voiceMale: 'de-DE-ConradNeural',     styles: [] },
    'es':    { voiceFemale: 'es-ES-ElviraNeural',       voiceMale: 'es-ES-AlvaroNeural',     styles: [] },
    'ko':    { voiceFemale: 'ko-KR-SunHiNeural',        voiceMale: 'ko-KR-InJoonNeural',     styles: ['chat','cheerful','sad','angry','friendly'] },
    'ru':    { voiceFemale: 'ru-RU-SvetlanaNeural',     voiceMale: 'ru-RU-DmitryNeural',     styles: [] },
    'pt-BR': { voiceFemale: 'pt-BR-FranciscaNeural',    voiceMale: 'pt-BR-AntonioNeural',    styles: [] },
    // 추가 Tier 1 언어 (28개)
    'ar':    { voiceFemale: 'ar-SA-ZariyahNeural',      voiceMale: 'ar-SA-HamedNeural',      styles: [] },
    'bn':    { voiceFemale: 'bn-IN-TanishaaNeural',     voiceMale: 'bn-IN-BashkarNeural',    styles: [] },
    'bg':    { voiceFemale: 'bg-BG-KalinaNeural',       voiceMale: 'bg-BG-BorislavNeural',   styles: [] },
    'zh-TW': { voiceFemale: 'zh-TW-HsiaoChenNeural',    voiceMale: 'zh-TW-YunJheNeural',     styles: [] },
    'hr':    { voiceFemale: 'hr-HR-GabrijelaNeural',    voiceMale: 'hr-HR-SreckoNeural',     styles: [] },
    'cs':    { voiceFemale: 'cs-CZ-VlastaNeural',       voiceMale: 'cs-CZ-AntoninNeural',    styles: [] },
    'da':    { voiceFemale: 'da-DK-ChristelNeural',     voiceMale: 'da-DK-JeppeNeural',      styles: [] },
    'nl':    { voiceFemale: 'nl-NL-ColetteNeural',      voiceMale: 'nl-NL-MaartenNeural',    styles: [] },
    'et':    { voiceFemale: 'et-EE-AnuNeural',           voiceMale: 'et-EE-KertNeural',       styles: [] },
    'fi':    { voiceFemale: 'fi-FI-NooraNeural',         voiceMale: 'fi-FI-HarriNeural',      styles: [] },
    'el':    { voiceFemale: 'el-GR-AthinaNeural',        voiceMale: 'el-GR-NestorasNeural',   styles: [] },
    'he':    { voiceFemale: 'he-IL-HilaNeural',          voiceMale: 'he-IL-AvriNeural',       styles: [] },
    'hi':    { voiceFemale: 'hi-IN-SwaraNeural',         voiceMale: 'hi-IN-ArjunNeural',      styles: [] },
    'hu':    { voiceFemale: 'hu-HU-NoemiNeural',         voiceMale: 'hu-HU-TamasNeural',      styles: [] },
    'id':    { voiceFemale: 'id-ID-GadisNeural',         voiceMale: 'id-ID-ArdiNeural',       styles: [] },
    'it':    { voiceFemale: 'it-IT-ElsaNeural',          voiceMale: 'it-IT-DiegoNeural',      styles: [] },
    'lv':    { voiceFemale: 'lv-LV-EveritaNeural',      voiceMale: 'lv-LV-NilsNeural',       styles: [] },
    'lt':    { voiceFemale: 'lt-LT-OnaNeural',           voiceMale: 'lt-LT-LeonasNeural',     styles: [] },
    'no':    { voiceFemale: 'nb-NO-PernilleNeural',      voiceMale: 'nb-NO-FinnNeural',       styles: [] },
    'pl':    { voiceFemale: 'pl-PL-AgnieszkaNeural',     voiceMale: 'pl-PL-MarekNeural',      styles: [] },
    'ro':    { voiceFemale: 'ro-RO-AlinaNeural',         voiceMale: 'ro-RO-EmilNeural',       styles: [] },
    'sr':    { voiceFemale: 'sr-RS-SophieNeural',        voiceMale: 'sr-RS-NicholasNeural',   styles: [] },
    'sk':    { voiceFemale: 'sk-SK-ViktoriaNeural',      voiceMale: 'sk-SK-LukasNeural',      styles: [] },
    'sl':    { voiceFemale: 'sl-SI-PetraNeural',         voiceMale: 'sl-SI-RokNeural',        styles: [] },
    'sw':    { voiceFemale: 'sw-KE-ZuriNeural',          voiceMale: 'sw-KE-RafikiNeural',     styles: [] },
    'sv':    { voiceFemale: 'sv-SE-SofieNeural',         voiceMale: 'sv-SE-MattiasNeural',    styles: [] },
    'th':    { voiceFemale: 'th-TH-PremwadeeNeural',     voiceMale: 'th-TH-NiwatNeural',      styles: [] },
    'tr':    { voiceFemale: 'tr-TR-EmelNeural',           voiceMale: 'tr-TR-AhmetNeural',      styles: [] },
    'uk':    { voiceFemale: 'uk-UA-PolinaNeural',         voiceMale: 'uk-UA-OstapNeural',      styles: [] },
};

// 간단한 deterministic 해시 — dialogueSeed로부터 스왑 여부 결정
const simpleHash = (str) => {
    // 숫자 등 문자열이 아닌 값이 와도 죽지 않게, 문자열로 바꾼 값 하나만 쓴다.
    const s = String(str || '');
    let h = 0;
    for (let i = 0; i < s.length; i++) {
        h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    }
    return Math.abs(h);
};

// SSML 이스케이프
const escapeXml = (s) => String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

// Gemini selected_emotion → Azure TTS style 매핑
const EMOTION_TO_STYLE = {
    'frustrated':    'angry',
    'angry':         'angry',
    'annoyed':       'angry',
    'impatient':     'angry',
    'sad':           'sad',
    'disappointed':  'sad',
    'homesick':      'sad',
    'lonely':        'sad',
    'cheerful':      'cheerful',
    'excited':       'excited',
    'happy':         'cheerful',
    'grateful':      'cheerful',
    'relieved':      'cheerful',
    'delighted':     'cheerful',
    'curious':       'friendly',
    'friendly':      'friendly',
    'interested':    'friendly',
    'surprised':     'friendly',
    'hopeful':       'hopeful',
    'optimistic':    'hopeful',
    'hesitant':      'gentle',
    'shy':           'gentle',
    'nervous':       'gentle',
    'embarrassed':   'gentle',
    'uncertain':     'gentle',
    'worried':       'gentle',
    'calm':          'calm',
    'confident':     'chat',
    'apologetic':    'empathetic',
    'empathetic':    'empathetic',
    'sympathetic':   'empathetic',
    'concerned':     'empathetic',
    'serious':       'serious',
    'urgent':        'fearful',
    'fearful':       'fearful',
    'panicked':      'fearful',
};

// 2026-06-11 서버 권위 확립: optionalAuth → requireAuth (모든 실유저는 익명 포함 토큰 보유)
//   + rate limit + 글자수 상한. 무토큰 스크립트가 Azure 과금을 무한 유발하던 구멍 차단.
const MAX_TTS_CHARS = 1200; // Listening 장문 지문(~500자) + 대화 turns 합산 여유 포함
router.post('/api/azure-tts', requireAuth, rateLimit('azure-tts', { perMinute: 30, perHour: 400 }), async (req, res) => {
    const { text, langCode, emotion, byokAzureKey, byokAzureRegion, turns, dialogueSeed, durable } = req.body;
    // text 또는 turns 둘 중 하나는 필수
    if (!text && !(Array.isArray(turns) && turns.length > 0)) {
        return res.status(400).json({ error: 'Missing text or turns' });
    }
    const totalChars = (typeof text === 'string' ? text.length : 0)
        + (Array.isArray(turns) ? turns.reduce((s, t) => s + (typeof t?.text === 'string' ? t.text.length : 0), 0) : 0);
    if (totalChars > MAX_TTS_CHARS) {
        return res.status(413).json({ error: `Text too long (max ${MAX_TTS_CHARS} chars)` });
    }

    // 키·리전은 짝으로만 고른다 — 서버 키는 서버 리전과만, 사용자 리전은 사용자 키와만(utils/azureCreds.js).
    const creds = resolveAzureCreds(byokAzureKey, byokAzureRegion, AZURE_KEY, AZURE_REGION);
    if (creds.error) return res.status(400).json({ error: creds.error });
    const azureKey    = creds.key;
    const azureRegion = creds.region;
    if (!azureKey || !azureRegion) return res.status(500).json({ error: 'Azure TTS not configured' });

    const voiceInfo       = AZURE_TTS_VOICE_MAP[langCode] || { voiceFemale: 'en-US-JennyNeural', voiceMale: 'en-US-GuyNeural', styles: ['chat'] };
    const voiceFemale     = voiceInfo.voiceFemale || voiceInfo.voice || 'en-US-JennyNeural';
    const voiceMale       = voiceInfo.voiceMale || voiceFemale; // 남성 voice 없으면 여성으로 폴백
    const locale          = voiceFemale.split('-').slice(0, 2).join('-');
    // 2026-06-06: emotion(mstts:express-as) 제거 — 과금 글자 절감(중립 톤). EMOTION_TO_STYLE/emotion 미사용.

    // ── SSML 생성 ──
    let ssml;
    if (Array.isArray(turns) && turns.length > 0) {
        // 대화 모드: speaker 'A'/'B'를 여성/남성 voice로 교차. dialogueSeed 기반 deterministic 스왑.
        const seedStr = dialogueSeed || turns.map(t => ((t && typeof t.text === 'string') ? t.text : '')).join('|');
        const swap = (simpleHash(seedStr) % 2) === 1;
        const voiceForA = swap ? voiceMale : voiceFemale;
        const voiceForB = swap ? voiceFemale : voiceMale;

        const voiceTags = turns
            .filter(t => t && typeof t.text === 'string' && t.text.trim())
            .map(t => {
                const speaker = (t.speaker || 'A').toString().toUpperCase();
                const chosen = speaker === 'B' ? voiceForB : voiceForA;
                const escaped = escapeXml(t.text);
                return `<voice xml:lang='${locale}' name='${chosen}'>${escaped}</voice>`;
            })
            .join('');
        ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xmlns:mstts='http://www.w3.org/2001/mstts' xml:lang='${locale}'>${voiceTags}</speak>`;
    } else {
        // 단일 voice 경로 (기존 동작 유지) — voiceFemale 기본 사용
        const escaped = escapeXml(text);
        ssml = `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xmlns:mstts='http://www.w3.org/2001/mstts' xml:lang='${locale}'><voice xml:lang='${locale}' name='${voiceFemale}'>${escaped}</voice></speak>`;
    }

    // 검증용 로그 토글 (기본 ON, TTS_LOG_VERBOSE=0 으로 끔)
    const VERBOSE = process.env.TTS_LOG_VERBOSE !== '0';
    const id = ttsCache.shortId(ssml);
    // billable = Azure 과금 기준 글자수 (<speak>,<voice> 태그는 과금 제외). express-as 제거 후엔 사실상 순수 텍스트.
    const billable = ssml.replace(/<\/?(speak|voice)[^>]*>/gi, '').length;

    // 캐시 조회 — 동일 SSML이면 Azure 재합성 없이 즉시 반환 (BYOK는 bypass)
    const useCache = !creds.byok;
    // durable: 고정/공통 콘텐츠(온보딩·seed)만 영속(Storage) write-through 캐시 사용
    const useDurable = useCache && durable === true && ttsDurable.isEnabled();
    if (useCache) {
        const hit = ttsCache.get(ssml);
        if (hit) {
            if (VERBOSE) console.log(`[AzureTTS] HIT  id=${id} lang=${langCode} billable=${billable} — 인메모리 캐시(Azure 0)`);
            recordTtsUsage(req.uid, { hit: true, billable });
            res.set('Content-Type', 'audio/mpeg');
            return res.send(hit);
        }
    }
    // 인메모리 miss → 영속(Storage) 캐시 조회 (durable 요청만). hit 시 hot 티어로 승격.
    if (useDurable) {
        const dHit = await ttsDurable.get(ssml);
        if (dHit) {
            ttsCache.set(ssml, dHit);
            if (VERBOSE) console.log(`[AzureTTS] DURABLE-HIT id=${id} lang=${langCode} billable=${billable} — Storage 캐시(Azure 0)`);
            recordTtsUsage(req.uid, { hit: true, billable });
            res.set('Content-Type', 'audio/mpeg');
            return res.send(dHit);
        }
    }

    try {
        const response = await axios.post(
            `https://${azureRegion}.tts.speech.microsoft.com/cognitiveservices/v1`,
            ssml,
            {
                headers: {
                    'Ocp-Apim-Subscription-Key': azureKey,
                    'Content-Type': 'application/ssml+xml',
                    'X-Microsoft-OutputFormat': 'audio-48khz-192kbitrate-mono-mp3',
                },
                responseType: 'arraybuffer',
            }
        );
        const buf = Buffer.from(response.data);
        if (useCache) ttsCache.set(ssml, buf); // 성공 응답만 캐시
        if (useDurable) ttsDurable.set(ssml, buf).catch(() => {}); // write-through(fire-and-forget) — 영속 저장
        if (VERBOSE) console.log(`[AzureTTS] MISS id=${id} lang=${langCode} billable=${billable} → Azure 합성(과금 발생)${creds.byok ? ' [BYOK·캐시제외]' : ''}${useDurable ? ' [durable→Storage]' : ''}`);
        if (useCache) recordTtsUsage(req.uid, { hit: false, billable }); // BYOK(our 비용 아님)는 제외
        res.set('Content-Type', 'audio/mpeg');
        res.send(buf);
    } catch (e) {
        console.error('[AzureTTS] Error:', e.response?.status, e.message);
        res.status(500).json({ error: 'Azure TTS failed' });
    }
});

// [TTS 라우팅 텔레메트리 2026-06-09] 클라가 매 TTS 재생마다 fire-and-forget 비콘 → Render 로그.
//   native(기기/네트워크 음성, 비용 0) vs azure-fallback(비용 발생) portion + 소스·언어·플랫폼 식별용.
//   응답 본문 불요(204). optionalAuth로 uid 있으면 기록(없어도 통과).
router.post('/api/tts/route-log', optionalAuth, rateLimit('route-log', { perMinute: 240 }), (req, res) => {
    try {
        const { source, engine, lang, platform, voice, localService, reason, count, threshold } = req.body || {};
        const uid = req.uid ? String(req.uid).slice(0, 8) : 'anon';
        // native 비콘은 과금(첫 재생) 시 1회만 옴 → 줄 수 = 과금 횟수
        // replay 비콘(2026-06-18)은 무차감 재생(캐시 적중, Azure 0과금)마다 1건 → 누가 얼마나 반복 재생하는지 +
        //   일일 카운트(count). threshold=true = daily 20 도달(광고 팝업 트리거 시점).
        const tail = engine === 'native'
            ? `voice="${voice || '?'}" localService=${localService}`
            : engine === 'replay'
            ? `count=${count != null ? count : '?'}${threshold ? ' THRESHOLD→adPrompt' : ''}`
            : engine === 'tts-ad'
            // daily-20 광고 프롬프트 선택 이벤트(2026-06-18): ad=rewarded(+20pt)|interstitial|interstitial-forced(X닫기).
            //   rewarded는 adReward.js 서버 로그도 남지만, interstitial은 클라 AdMob 전용이라 이 비콘이 유일한 Render 흔적.
            ? `ad=${reason || '?'} count=${count != null ? count : '?'}`
            : `reason=${reason || '?'}`;
        console.log(`[TTSRoute] uid=${uid} source=${source || '?'} engine=${engine || '?'} lang=${lang || '?'} platform=${platform || '?'} ${tail}`);
    } catch (e) {
        // 텔레메트리 실패는 무시 (재생 흐름에 영향 없음)
    }
    res.status(204).end();
});

module.exports = router;
