// Azure 받아쓰기(STT) 공용 — 프리토킹(/api/converse-stt)과 발음 평가의 "인식 기반 채점"이 같이 쓴다.
//   routes/converse.js 에 있던 표와 함수를 그대로 옮겼다(동작 동일). 달라진 점은 opts.detailed 하나뿐:
//   켜면 인식 결과에 확신도(Confidence)와 원형(Lexical)을 더해 준다. 끄면 예전과 같다.
const sdk = require('microsoft-cognitiveservices-speech-sdk');
const fs = require('fs');

// 앱 언어 코드 → Azure 받아쓰기 로캘
const STT_LOCALE = {
    'en': 'en-US', 'ja': 'ja-JP', 'zh': 'zh-CN', 'zh-CN': 'zh-CN', 'zh-TW': 'zh-TW',
    'ko': 'ko-KR', 'es': 'es-ES', 'fr': 'fr-FR', 'de': 'de-DE', 'ru': 'ru-RU',
    'pt-BR': 'pt-BR', 'pt': 'pt-BR', 'vi': 'vi-VN', 'ar': 'ar-SA', 'bn': 'bn-IN',
    'bg': 'bg-BG', 'hr': 'hr-HR', 'cs': 'cs-CZ', 'da': 'da-DK', 'nl': 'nl-NL',
    'et': 'et-EE', 'fi': 'fi-FI', 'el': 'el-GR', 'he': 'he-IL', 'hi': 'hi-IN',
    'hu': 'hu-HU', 'id': 'id-ID', 'it': 'it-IT', 'lv': 'lv-LV', 'lt': 'lt-LT',
    'no': 'nb-NO', 'pl': 'pl-PL', 'ro': 'ro-RO', 'sr': 'sr-RS', 'sk': 'sk-SK',
    'sl': 'sl-SI', 'sw': 'sw-KE', 'sv': 'sv-SE', 'th': 'th-TH', 'tr': 'tr-TR',
    'uk': 'uk-UA',
};

/**
 * 긴 발화(2~3문장, 중간 호흡) 안정 인식을 위한 Continuous Recognition.
 *
 * recognizeOnceAsync 는 첫 phrase 종료(=일정 침묵 감지) 시점에 즉시 종료해
 * 학습자가 호흡/생각하는 사이에 뒷문장이 잘림. Continuous는 audio 파일이 끝날 때까지
 * 모든 phrase를 recognized 이벤트로 캡처하고, sessionStopped 시점에 모아서 반환.
 *
 * opts.detailed = true 면 { transcript, lexical, confidence } 를 준다.
 *   lexical    = 숫자·기호를 풀어 쓴 소문자 원형(없으면 '')
 *   confidence = 구절별 확신도 평균 0~1(없으면 null)
 */
function recognizeFromWav(wavPath, azureLocale, azureKey, azureRegion, opts = {}) {
    const detailed = opts.detailed === true;
    return new Promise((resolve, reject) => {
        let recognizer;
        let timeoutHandle;
        let settled = false;
        const transcripts = [];
        const lexicals = [];
        const confidences = [];

        const safeClose = () => {
            if (timeoutHandle) { clearTimeout(timeoutHandle); timeoutHandle = null; }
            try { recognizer && recognizer.stopContinuousRecognitionAsync(() => { try { recognizer.close(); } catch { /* noop */ } }); }
            catch { try { recognizer && recognizer.close(); } catch { /* noop */ } }
        };
        const payload = (extra) => {
            const out = { transcript: transcripts.join(' ').trim(), durationMs: 0, ...extra };
            if (detailed) {
                out.lexical = lexicals.join(' ').trim();
                out.confidence = confidences.length
                    ? confidences.reduce((a, b) => a + b, 0) / confidences.length
                    : null;
            }
            return out;
        };
        const finish = (err, result) => {
            if (settled) return;
            settled = true;
            safeClose();
            if (err) reject(err);
            else resolve(result);
        };

        try {
            const audioConfig = sdk.AudioConfig.fromWavFileInput(fs.readFileSync(wavPath));
            const speechConfig = sdk.SpeechConfig.fromSubscription(azureKey, azureRegion);
            speechConfig.speechRecognitionLanguage = azureLocale;
            if (detailed) speechConfig.outputFormat = sdk.OutputFormat.Detailed;
            // 긴 발화 안정성을 위한 silence timeout 조정
            //   - EndSilence: phrase 종료 판단 침묵 길이 (기존 1500ms → 5000ms 로 대폭 연장)
            //   - InitialSilence: 시작 전 침묵 허용 (default 5000ms 유지)
            speechConfig.setProperty(sdk.PropertyId.SpeechServiceConnection_EndSilenceTimeoutMs, '5000');
            speechConfig.setProperty(sdk.PropertyId.SpeechServiceConnection_InitialSilenceTimeoutMs, '5000');

            recognizer = new sdk.SpeechRecognizer(speechConfig, audioConfig);

            recognizer.recognized = (_s, e) => {
                if (e?.result?.reason === sdk.ResultReason.RecognizedSpeech) {
                    const text = e.result.text || '';
                    if (text) transcripts.push(text);
                    if (detailed && text) {
                        // 상세 결과가 없거나 모양이 달라도 받아쓰기 글은 그대로 쓴다.
                        try {
                            const raw = e.result.properties?.getProperty(sdk.PropertyId.SpeechServiceResponse_JsonResult);
                            const best = raw ? JSON.parse(raw)?.NBest?.[0] : null;
                            if (best && typeof best.Lexical === 'string' && best.Lexical) lexicals.push(best.Lexical);
                            if (best && typeof best.Confidence === 'number' && best.Confidence >= 0 && best.Confidence <= 1) {
                                confidences.push(best.Confidence);
                            }
                        } catch { /* noop */ }
                    }
                }
            };
            recognizer.canceled = (_s, e) => {
                const errCode = e?.errorCode;
                const errDetails = e?.errorDetails || '';
                // EndOfStream 은 정상 종료 (audio 파일 끝). NoError 도 정상.
                if (errCode && errCode !== sdk.CancellationErrorCode.NoError) {
                    console.warn(`[Azure STT canceled] code=${errCode} details=${errDetails}`);
                }
                // canceled 이후 sessionStopped 이 자연스럽게 와서 finish 처리
            };
            recognizer.sessionStopped = (_s, _e) => {
                finish(null, payload());
            };

            // 안전장치: 60초 후에도 sessionStopped 안 오면 강제 종료
            timeoutHandle = setTimeout(() => {
                console.warn('[Azure STT] timeout 60s — forcing finish');
                finish(null, payload({ reason: 'Timeout' }));
            }, 60000);

            recognizer.startContinuousRecognitionAsync(
                () => { /* started */ },
                (err) => finish(new Error(`STT start failed: ${err}`)),
            );
        } catch (e) {
            finish(e);
        }
    });
}

module.exports = { STT_LOCALE, recognizeFromWav };
