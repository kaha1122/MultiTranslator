const express = require('express');
const sdk = require('microsoft-cognitiveservices-speech-sdk');
const fs = require('fs');
const axios = require('axios');
const ffmpeg = require('fluent-ffmpeg');
const multer = require('multer');
const { requireAuth } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rateLimit');
const { callGeminiText } = require('../utils/geminiCall');
const { resolveAzureCreds } = require('../utils/azureCreds');
const { createStash } = require('../utils/pendingStash');
const { pronPlan, scoreByRecognition, splitWords } = require('../utils/pronScore');
const { recognizeFromWav } = require('../utils/azureStt');

const router = express.Router();

// 발음 코칭 팁 인메모리 LRU 캐시 — (refText + sourceLang + 점수밴드)별 재사용.
//   반복 연습·유저 간 동일 단어/점수대는 같은 팁 → Gemini 호출 급감 + 503 회피.
const coachCache = new Map();
const COACH_MAX = Number(process.env.COACH_CACHE_MAX || 1000);
const scoreBucket = (s) => (s >= 90 ? '90' : s >= 80 ? '80' : s >= 60 ? '60' : '0');

const UPLOADS_DIR = 'uploads/';
if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
// fileSize 상한 — 무제한 업로드(디스크/ffmpeg DoS) 차단. 발음 녹음은 수십 초 = 1~2MB 수준
const upload = multer({ dest: UPLOADS_DIR, limits: { fileSize: 10 * 1024 * 1024 } });

const AZURE_KEY = process.env.AZURE_SPEECH_KEY;
const AZURE_REGION = process.env.AZURE_SPEECH_REGION;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const { geminiUrl } = require('../config/gemini');

/**
 * 1. Azure Pronunciation Assessment (single attempt)
 */
async function analyzePronunciationAttempt(audioBuffer, referenceText, targetLanguage, azureKey, azureRegion) {
    return new Promise((resolve, reject) => {
        const audioConfig = sdk.AudioConfig.fromWavFileInput(audioBuffer);
        const speechConfig = sdk.SpeechConfig.fromSubscription(azureKey, azureRegion);

        // 로캘은 utils/pronScore.js 의 pronPlan 이 고른다 — 발음 평가가 되는 언어만 이 함수로 온다.
        //   (예전에는 표에 없는 언어를 전부 en-US 로 채점했다.)
        speechConfig.speechRecognitionLanguage = targetLanguage;

        const pronConfig = new sdk.PronunciationAssessmentConfig(
            referenceText,
            sdk.PronunciationAssessmentGradingSystem.HundredMark,
            sdk.PronunciationAssessmentGranularity.Phoneme,
            true
        );
        pronConfig.enableProsodyAssessment = true;

        const recognizer = new sdk.SpeechRecognizer(speechConfig, audioConfig);
        pronConfig.applyTo(recognizer);

        recognizer.recognizeOnceAsync(result => {
            try {
                // 진단 로그: Azure 응답의 실제 내용 파악 (2026-04-24 장애 조사)
                const reasonName = sdk.ResultReason[result.reason] ?? `unknown(${result.reason})`;
                console.log(`[Azure-Diag] reason=${reasonName} lang=${targetLanguage} text="${(result.text || '').slice(0,60)}" refText="${(referenceText || '').slice(0,60)}" duration=${result.duration || 0}`);
                if (result.reason === sdk.ResultReason.Canceled) {
                    try {
                        const cancel = sdk.CancellationDetails.fromResult(result);
                        console.error(`[Azure-Diag] Cancelled: reason=${cancel.reason} errorCode=${cancel.errorCode} errorDetails="${cancel.errorDetails}"`);
                    } catch (e) {
                        console.error(`[Azure-Diag] fromResult(cancel) 실패:`, e?.message);
                    }
                }
                const jsonRaw = result.properties?.getProperty(sdk.PropertyId.SpeechServiceResponse_JsonResult);
                if (!jsonRaw) {
                    console.warn(`[Azure-Diag] SpeechServiceResponse_JsonResult 비어있음 — NoMatch 또는 Cancel 상황`);
                }
                const pronResult = sdk.PronunciationAssessmentResult.fromResult(result);
                const realProsody = pronResult.prosodyScore;
                const displayProsody = realProsody > 0
                    ? realProsody
                    : Math.round((pronResult.fluencyScore + pronResult.accuracyScore) / 2);
                const output = {
                    pronunciationScore: realProsody > 0
                        ? pronResult.pronunciationScore
                        : Math.round(
                            pronResult.accuracyScore * 0.4 +
                            pronResult.completenessScore * 0.2 +
                            pronResult.fluencyScore * 0.2 +
                            displayProsody * 0.2
                          ),
                    accuracyScore: pronResult.accuracyScore,
                    fluencyScore: pronResult.fluencyScore,
                    completenessScore: pronResult.completenessScore,
                    prosodyScore: displayProsody,
                    words: pronResult.detailResult.Words.map(w => ({
                        word: w.Word,
                        accuracyScore: w.PronunciationAssessment.AccuracyScore,
                        errorType: w.PronunciationAssessment.ErrorType,
                        // 1순위: Phonemes에 실제 기호 (영/불/독/서/러 등 IPA)
                        // 2순위: Phonemes의 NBestPhonemes 첫 후보 (Azure 내부 대체 기호)
                        // 3순위: Syllables (ja/zh/ko CJK 음절)
                        // 4순위: Phonemes 원본(빈 값이어도 점수는 있으므로 표시)
                        phonemes: (() => {
                            const hasPhonemeSymbols = w.Phonemes && w.Phonemes.some(p => p.Phoneme);
                            if (hasPhonemeSymbols) {
                                return w.Phonemes.map(p => ({
                                    phoneme: p.Phoneme || '',
                                    accuracyScore: p.PronunciationAssessment.AccuracyScore
                                }));
                            }
                            // NBestPhonemes fallback — 카타카나/한자 외래어 등에서 간혹 채워져 있음
                            const hasNBest = w.Phonemes && w.Phonemes.some(p => Array.isArray(p.NBestPhonemes) && p.NBestPhonemes.some(np => np.Phoneme));
                            if (hasNBest) {
                                return w.Phonemes.map(p => ({
                                    phoneme: (p.NBestPhonemes && p.NBestPhonemes[0] && p.NBestPhonemes[0].Phoneme) || '',
                                    accuracyScore: p.PronunciationAssessment.AccuracyScore
                                }));
                            }
                            if (w.Syllables && w.Syllables.length > 0) {
                                return w.Syllables.map(s => ({
                                    phoneme: s.Syllable || '',
                                    accuracyScore: s.PronunciationAssessment.AccuracyScore
                                }));
                            }
                            return (w.Phonemes || []).map(p => ({
                                phoneme: p.Phoneme || '',
                                accuracyScore: p.PronunciationAssessment.AccuracyScore
                            }));
                        })()
                    }))
                };
                recognizer.close();
                resolve(output);
            } catch (err) {
                // fromResult 내부에서 throwIfNullOrUndefined:json 등이 동기 throw되는 경우 보호
                recognizer.close();
                reject(err);
            }
        }, err => {
            recognizer.close();
            reject(err);
        });
    });
}

// Azure Speech transient 장애(throwIfNullOrUndefined:json, 지역 블립 등) 대응:
// 3회 시도(500ms → 1500ms backoff). 정상 케이스는 1회차에서 성공하므로 p50 영향 없음.
async function analyzePronunciation(audioPath, referenceText, langCode, azureKey = AZURE_KEY, azureRegion = AZURE_REGION) {
    const plan = pronPlan(langCode);
    if (plan.guessed) console.warn(`[Azure] 모르는 언어 코드 "${String(langCode).slice(0, 20)}" — en-US 로 채점(예전 동작)`);
    const audioBuffer = plan.mode === 'assess' ? fs.readFileSync(audioPath) : null;
    const delays = [0, 500, 1500];
    let lastError;
    for (let attempt = 1; attempt <= delays.length; attempt++) {
        if (delays[attempt - 1] > 0) {
            await new Promise(r => setTimeout(r, delays[attempt - 1]));
        }
        try {
            const result = plan.mode === 'recognition'
                ? await assessByRecognition(audioPath, referenceText, plan.locale, azureKey, azureRegion)
                : await analyzePronunciationAttempt(audioBuffer, referenceText, plan.locale, azureKey, azureRegion);
            if (attempt > 1) console.log(`[Azure] Pronunciation retry succeeded on attempt ${attempt}`);
            return result;
        } catch (err) {
            lastError = err;
            console.warn(`[Azure] Pronunciation attempt ${attempt}/${delays.length} failed: ${err?.message || err}`);
            if (err?.noRetry) break; // 아무 말도 안 들린 녹음은 다시 보내도 같다
        }
    }
    throw lastError;
}

// Azure 발음 평가가 없는 언어: 그 언어 받아쓰기 결과를 기준 문장과 견줘 점수를 낸다(utils/pronScore.js).
async function assessByRecognition(audioPath, referenceText, locale, azureKey, azureRegion) {
    const heard = await recognizeFromWav(audioPath, locale, azureKey, azureRegion, { detailed: true });
    console.log(`[Azure-Diag] recognition-mode lang=${locale} text="${(heard.transcript || '').slice(0, 60)}" refText="${(referenceText || '').slice(0, 60)}" conf=${heard.confidence ?? 'n/a'}`);
    if (!heard.transcript) {
        // 발음 평가 쪽도 아무 말이 안 들리면 실패로 끝난다(사용 횟수 안 깎임) — 같은 결과로 맞춘다.
        const err = new Error('no speech recognized');
        err.noRetry = true;
        throw err;
    }
    return scoreByRecognition(referenceText, heard, locale);
}

/**
 * 2. Gemini Coaching Tip Generation
 */
async function generateCoachingTip(referenceText, assessmentData, sourceLangCode, geminiKey = GEMINI_API_KEY) {
    const langNames = {
        'ko': 'Korean',
        'en': 'English',
        'ja': 'Japanese',
        'zh': 'Chinese (Simplified)',
        'zh-CN': 'Chinese (Simplified)',
        'zh-TW': 'Chinese (Traditional)',
        'es': 'Spanish',
        'fr': 'French',
        'de': 'German',
        'ru': 'Russian',
        'pt-BR': 'Portuguese (Brazil)',
        'pt': 'Portuguese',
        'vi': 'Vietnamese',
    };
    const targetLangName = langNames[sourceLangCode] || langNames[sourceLangCode?.split('-')[0]] || 'English';

    const fallbacks = {
        'ko': '현재 AI 코치 연결이 원활하지 않지만, 발음 연습을 응원합니다!',
        'en': 'The AI Coach is currently unavailable, but keep up the great pronunciation practice!',
        'ja': '現在AIコーチの接続が不安定ですが、発音練習を応援しています！',
        'zh': '目前AI教练连接不畅，但我们支持你的发音练习！',
        'ru': 'AI-тренер временно недоступен, но продолжайте практиковать произношение!',
        'pt': 'O treinador de IA está temporariamente indisponível, mas continue praticando a pronúncia!'
    };
    const fallbackTip = fallbacks[sourceLangCode?.split('-')[0]] || fallbacks['ko'];

    // 캐시 조회 — (refText + sourceLang + 점수밴드). 같은 단어/점수대는 같은 팁 재사용(Gemini 0).
    const cacheKey = `${sourceLangCode}|${scoreBucket(assessmentData.pronunciationScore || 0)}|${referenceText}`;
    const cachedTip = coachCache.get(cacheKey);
    if (cachedTip !== undefined) {
        coachCache.delete(cacheKey); coachCache.set(cacheKey, cachedTip); // LRU 갱신
        return cachedTip;
    }

    // 받아쓰기로 채점한 언어(mode 'recognition')는 음소·억양 자료가 없다 — 있는 것만 넘기고 지어내지 말라고 적는다.
    const isRecog = assessmentData.mode === 'recognition';
    const resultsBlock = isRecog
        ? `This language has no phoneme-level scoring, so the result below comes from a speech recognizer.
    - Overall match score: ${assessmentData.pronunciationScore}
    - What the recognizer heard: "${assessmentData.recognizedText || ''}"

    Word-level result:
    ${assessmentData.words.map(w => {
        const state = w.errorType === 'Omission' ? 'not heard' : w.accuracyScore >= 75 ? 'recognized' : 'heard differently';
        return `- "${w.word}": ${state} (${w.accuracyScore})`;
    }).join('\n')}`
        : `Here are their Azure Pronunciation Assessment results:
    - Overall Score: ${assessmentData.pronunciationScore}
    - Accuracy: ${assessmentData.accuracyScore}
    - Fluency: ${assessmentData.fluencyScore}

    Word-level breakdown (with phoneme detail where available):
    ${assessmentData.words.map(w => {
        const phonemeDetail = w.phonemes?.length
            ? ` [phonemes: ${w.phonemes.map(p => `${p.phoneme}(${p.accuracyScore})`).join(', ')}]`
            : '';
        return `- "${w.word}": Accuracy ${w.accuracyScore}, Error: ${w.errorType}${phonemeDetail}`;
    }).join('\n')}`;
    const recogRule = isRecog
        ? `
    5. You only know which words the recognizer understood. Do NOT invent phoneme-level or intonation details. If some words were not recognized, name them and suggest saying them slowly and clearly.`
        : '';

    const prompt = `
    You are a friendly and expert pronunciation coach.
    A student tried to say: "${referenceText}"

    ${resultsBlock}

    Based on this data, provide ONE short, encouraging coaching tip (max 2 sentences) in EXACTLY ${targetLangName}.
    CRITICAL RULES:
    1. Write the entire tip in ${targetLangName}. However, when referring to specific words or phonemes, ALWAYS use the ORIGINAL script/characters from the student's sentence (e.g., write "电影" or "diànyǐng", NEVER translate them into ${targetLangName} equivalents like "영화" or "movie").
    2. Vary your responses! Do not use generic fallback phrases. Provide unique insight based on actual performance.
    3. If they scored 100/100, enthusiastically praise their perfect pronunciation with varied phrasing.
    4. Return ONLY the tip text in ${targetLangName}, nothing else.${recogRule}
    `;

    // callGeminiText: Flash-Lite 재시도 → 503 등 시 Flash로 자동 폴백 (코칭 503 무방비 해소)
    const result = await callGeminiText(prompt, geminiKey, {
        genConfig: { temperature: 1.0, topK: 40, topP: 0.95 },
        label: 'CoachingTip',
    });
    if (result.text) {
        coachCache.set(cacheKey, result.text);
        while (coachCache.size > COACH_MAX) coachCache.delete(coachCache.keys().next().value);
        return result.text;
    }
    return fallbackTip; // Flash 폴백까지 실패 — 정적 폴백(캐시 안 함)
}

// ── 코칭 따로 받기 ─────────────────────────────────────────────────────────
// /analyze 가 deferCoaching 으로 점수만 먼저 돌려줄 때, 뒤에서 만들고 있는 코칭을 잠깐 맡아 둔다.
//   맡아 두는 자리는 utils/pendingStash.js (서버 1대 메모리 — 서버가 다시 뜨면 앱은 코칭 없이 점수만 보여 준다).
const COACH_WAIT_MS = Number(process.env.COACH_WAIT_MS || 25000);
const pendingCoach = createStash();
const stashCoaching = (uid, promise) => pendingCoach.put(uid, promise);

router.post('/api/pron-coach', requireAuth, rateLimit('pron-coach', { perMinute: 30, perHour: 300 }), async (req, res) => {
    // 없는 표·시간 지난 표·남의 표는 모두 같은 답 — 표가 있는지조차 알려 주지 않는다.
    const pending = pendingCoach.get(req.body?.token, req.uid);
    if (!pending) return res.status(404).json({ error: 'coach_not_found' });
    const tip = await pendingCoach.wait(pending, COACH_WAIT_MS, '');
    res.json({ tip: tip || '' });
});

/**
 * Main Analysis Endpoint
 */
// 2026-06-11 서버 권위 확립: 인증을 multer 앞에 배치 — 무토큰 요청이 디스크에 파일을
// 쓰기 전에 차단. 발음평가는 최고가 경로(STT+Enhanced)라 rate limit 필수.
router.post('/analyze', requireAuth, rateLimit('analyze', { perMinute: 20, perHour: 200 }), upload.single('audio'), async (req, res) => {
    const originalAudioPath = req.file?.path;
    const referenceText = typeof req.body.text === 'string' ? req.body.text.trim() : '';
    const langCode = req.body.lang || 'en';

    // 'undefined'/'null'은 클라 FormData가 JS undefined/null을 문자열화한 값 — 빈 텍스트와 동일 취급.
    //   이게 통과하면 Azure가 refText="undefined"로 엉뚱하게 평가(2026-06-21 GBqG... 사례).
    if (!originalAudioPath || !referenceText || referenceText === 'undefined' || referenceText === 'null') {
        if (originalAudioPath) { try { fs.unlinkSync(originalAudioPath); } catch (_) { /* noop */ } }
        return res.status(400).json({ error: "Missing audio or text" });
    }
    if (referenceText.length > 1000) {
        try { fs.unlinkSync(originalAudioPath); } catch (_) { /* noop */ }
        return res.status(413).json({ error: 'Reference text too long (max 1000 chars)' });
    }
    // 키·리전은 짝으로만 고른다 — 서버 키는 서버 리전과만, 사용자 리전은 사용자 키와만(utils/azureCreds.js).
    const azureCreds = resolveAzureCreds(req.body.userAzureKey, req.body.userAzureRegion, AZURE_KEY, AZURE_REGION);
    if (azureCreds.error) {
        try { fs.unlinkSync(originalAudioPath); } catch (_) { /* noop */ }
        return res.status(400).json({ error: azureCreds.error });
    }
    // 받아쓰기로 채점하는 언어인데 기준 문장에 낱말이 하나도 없으면(기호·이모지뿐) 채점할 것이 없다.
    const plan = pronPlan(langCode);
    if (plan.mode === 'recognition' && splitWords(referenceText, plan.locale).length === 0) {
        try { fs.unlinkSync(originalAudioPath); } catch (_) { /* noop */ }
        return res.status(400).json({ error: "Missing audio or text" });
    }

    const audioPath = `${originalAudioPath}.wav`;

    try {
        await new Promise((resolve, reject) => {
            ffmpeg(originalAudioPath)
                .toFormat('wav')
                .audioChannels(1)
                .audioFrequency(16000)
                .audioCodec('pcm_s16le')
                .on('error', (err) => reject(err))
                .on('end', () => resolve())
                .save(audioPath);
        });

        const azureKeyToUse = azureCreds.key;
        const azureRegionToUse = azureCreds.region;
        const geminiKeyToUse = req.body.userGeminiKey || GEMINI_API_KEY;

        const assessment = await analyzePronunciation(audioPath, referenceText, langCode, azureKeyToUse, azureRegionToUse);
        // 온보딩 첫발음 등은 코칭 팁을 표시하지 않으므로 Gemini 호출 생략(불필요 과금/지연 제거)
        const skipCoaching = req.body.skipCoaching === '1' || req.body.skipCoaching === true;
        // deferCoaching: 점수를 먼저 돌려주고 코칭은 뒤에서 만든다. 앱은 받은 표(token)로 /api/pron-coach 에서 가져간다.
        //   이 값을 안 보내는 옛 앱은 예전처럼 코칭까지 기다렸다가 한 번에 받는다.
        const deferCoaching = !skipCoaching && (req.body.deferCoaching === '1' || req.body.deferCoaching === true);
        let coaching;
        if (skipCoaching) {
            coaching = { tip: '' };
        } else if (deferCoaching) {
            const pending = generateCoachingTip(referenceText, assessment, req.body.sourceLang, geminiKeyToUse)
                .catch((e) => { console.warn('[CoachingTip] deferred failed:', e?.message || e); return ''; });
            coaching = { tip: '', token: stashCoaching(req.uid, pending) };
        } else {
            coaching = { tip: await generateCoachingTip(referenceText, assessment, req.body.sourceLang, geminiKeyToUse) };
        }

        if (fs.existsSync(originalAudioPath)) fs.unlinkSync(originalAudioPath);
        if (fs.existsSync(audioPath)) fs.unlinkSync(audioPath);

        res.json({
            assessment,
            coaching
        });
    } catch (error) {
        console.error("Analysis Pipeline Failed:", error);
        if (originalAudioPath && fs.existsSync(originalAudioPath)) fs.unlinkSync(originalAudioPath);
        if (audioPath && fs.existsSync(audioPath)) fs.unlinkSync(audioPath);
        res.status(500).json({ error: "Internal Server Error", details: error.message });
    }
});

module.exports = router;
