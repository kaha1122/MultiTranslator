// 번역 요청(번역 탭의 [번역] 단추). (App.jsx 에서 옮김 — 2026-12-19)
//   App 안에 있던 코드를 글자 그대로 옮긴 것이라 동작은 같다. App 의 값은 인자로 받고, App 이 쓰는 것만 돌려준다.
import { useEffect, useRef } from 'react';
import { fetchWithTimeout } from '../utils/authFetch';
import { stripAnnotations } from '../utils/stripAnnotations';
import { ALL_LANGUAGES, getLangName } from '../config/languages';

export function useTranslateFlow({
  user, tier, incrementTrialCard, bonusPoints, byokGeminiKey, incrementDailyGenerate, addAdPoints,
  requestLimitModal, canSpendPoints, viewMode, inputText, sourceLang, setDetectedLang,
  setSourceTranslation, setDetectionFailed, targetLangs, setTranslations, setLearningTips,
  setPronunciations, setTranslationExamples, setIsTranslating, setIsGeneratingTips,
  setSavedLangCodes, setPracticeResults, setInputType, setTranslationDifficulty,
}) {
  // '번역' 버튼을 눌렀을 때 실행되는 메인 함수
  // AI가 입력 언어를 자동 감지한 뒤 38개 언어 중 적절한 타겟으로 번역합니다.
  const handleTranslate = async (retryCount = 0) => {
    if (!inputText.trim()) return;
    if (retryCount === 0 && !canSpendPoints(1, 'translationGen')) return; // 2026-06-16: 잔액<1 차단(최초 시도만)

    // 2026-06-10: 번역 생성도 1점 차감 (Vocab/Scene 생성과 동일). Trial 0점이면 차단 + 충전 팝업.
    //   하드캡 없음 → requestLimitModal이 'points'(충전 가능) 사유로 표시. retryCount>0(내부 재시도)은 재게이트 안 함.
    if (retryCount === 0 && tier === 'trial' && bonusPoints < 1) {
      requestLimitModal('translation');
      return;
    }

    setIsTranslating(true);
    setIsGeneratingTips(true);
    setLearningTips({});
    setSavedLangCodes(new Set()); // 새 번역 시 별 저장 상태 초기화
    setPronunciations({});
    setPracticeResults({});
    setTranslationExamples({});
    setDetectedLang('');
    setSourceTranslation('');
    setDetectionFailed(false);

    try {
      const sourceLangName = getLangName(sourceLang);
      const targetLangNames = targetLangs.map(code => getLangName(code));
      const supportedCodes = ALL_LANGUAGES.map(l => l.code);

      const prompt = `
        You are a professional multilingual translator and language tutor.

        [ABSOLUTE OUTPUT RULE — READ FIRST, APPLIES TO ALL TASKS BELOW]
        All explanatory text inside these fields MUST be written 100% in ${sourceLangName} (language code "${sourceLang}"), the user's native language:
          - every string in "tips"
          - every string in "detectedLangTip"
          - every "exampleTranslation"
        Target-language phrases/words may be quoted verbatim inside those strings, but ALL SURROUNDING EXPLANATION MUST BE ${sourceLangName}. Never write an entire tip in a target language. Never mix languages mid-sentence. If uncertain, default to ${sourceLangName}.

        Example — sourceLang="ko" (Korean), targetLang="ja" (Japanese):
          ✅ CORRECT (explanation in Korean, Japanese only quoted):
             "「主要な点」은 '주요한 점'이라는 뜻으로, 회의의 핵심 요지를 가리킬 때 씁니다."
          ❌ WRONG (explanation in Japanese — FORBIDDEN):
             "「主要な点（しゅうようなてん）」は「main points」の訳で、文脈から「会議の要点」などを指します。"
        The same principle applies to every sourceLang/targetLang pair: explanation stays in ${sourceLangName}; only the quoted foreign phrase is in the target language.

        [Context]
        - User's native language: ${sourceLangName} (code: ${sourceLang})
        - Source text: "${inputText}"
        - Target languages (in order): ${targetLangNames.join(', ')} (codes: ${targetLangs.join(', ')})
        - Supported language codes: ${supportedCodes.join(', ')}

        [Task 0: Input Language Detection]
        Detect the language of the source text and return as "detectedLang".
        It MUST be one of the supported codes above.
        If the text is ambiguous, numeric, emoji-only, or not a natural language, return "other".

        [Task 1: Translation]
        Translate the source text into each target language listed above.
        If a target language equals detectedLang, copy the source text as-is.

        [Task 2: Input Type]
        Classify as "word" (single word/idiom) or "sentence".

        [Task 3: Educational Tips]
        "tips" is an ordered array of length ${targetLangs.length}, one entry per target language in the same order as listed above.
        Each entry is an array of 2-3 tip strings — ALL written in ${sourceLangName} per the ABSOLUTE OUTPUT RULE above.
        - sentence type: 2-3 grammar/nuance/usage notes explaining how the translation in that target language works.
        - word type: (1) Meaning & Part of Speech (2) Synonyms/Antonyms (3) Example sentence.
        Self-check before returning: if any tip string reads as if written in the target language (Japanese, Chinese, etc.), rewrite it in ${sourceLangName}.

        [Task 4: Pronunciation — applies to BOTH "pronunciation" and "examplePronunciation" fields]
        en: IPA / ja: Hiragana / zh-CN: Pinyin / ru: Rewrite with accent marks (´) on stressed vowels per standard Russian dictionary stress (ё and single-syllable words excluded) / others: Romanization
        **CRITICAL: For zh-CN/zh/ja/ru, the "pronunciation" and "examplePronunciation" fields MUST be non-empty strings. For other languages, may be empty string ''. An empty value for zh-CN/zh/ja/ru makes the response invalid.**
        examplePronunciation = pronunciation rendering of the "example" sentence (skip if type=sentence and no example present).

        [Task 5: Difficulty Classification]
        Classify the source text difficulty as one of: "basic", "intermediate", "advanced".
        - "basic": simple everyday words/phrases a beginner would learn first
        - "intermediate": natural daily expressions, moderate vocabulary
        - "advanced": complex structures, idioms, nuanced or specialized language

        [Task 6: Example Sentence (word type only)]
        If type is "word", generate ONE natural example sentence for each target language using the translated word.
        Also provide a translation of that example sentence in ${sourceLangName}.
        If type is "sentence", omit the "example" and "exampleTranslation" fields from each entry.

        [Task 7: Source-Side Translation — conditional]
        If detectedLang is a supported code AND detectedLang !== "${sourceLang}",
        translate the source text into ${sourceLangName} and return as top-level "sourceTranslation".
        Otherwise omit the "sourceTranslation" field entirely.

        [Task 8: Detected-Language Extra Card — conditional]
        If detectedLang is a supported code AND detectedLang !== "${sourceLang}" AND detectedLang is NOT in [${targetLangs.join(', ')}],
        also return:
        - "detectedLangData": { "translation": "<the original source text, verbatim>", "pronunciation": "<per Task 4 rule for detectedLang>", "example": "<word type only>", "exampleTranslation": "<word type only>", "examplePronunciation": "<per Task 4, word type only>" }
        - "detectedLangTip": [ 2-3 tips about detectedLang grammar/usage for the source text, each string written in ${sourceLangName} (code "${sourceLang}") — DO NOT write in detectedLang or any other language ]
        Otherwise omit both "detectedLangData" and "detectedLangTip" fields entirely.

        [Output — valid JSON only, no markdown]
        {
          "detectedLang": "<code or 'other'>",
          "type": "word" | "sentence",
          "difficulty": "basic" | "intermediate" | "advanced",
          "tips": [
            ${targetLangNames.map(name => `["<explanation in ${sourceLangName} about how the ${name} translation works>", "<another explanation in ${sourceLangName}>"]`).join(',\n            ')}
          ],
          "data": {
            ${targetLangs.map(code => `"${code}": { "translation": "...", "pronunciation": "<per Task 4>", "example": "...", "exampleTranslation": "...", "examplePronunciation": "<per Task 4 for example sentence>" }`).join(',\n            ')}
          }
          // Optional: "sourceTranslation", "detectedLangData", "detectedLangTip" per Tasks 7 & 8
        }
      `;

      const SERVER_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';
      const idToken = await user?.getIdToken();
      const response = await fetchWithTimeout(`${SERVER_URL}/api/translate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(idToken && { Authorization: `Bearer ${idToken}` }) },
        body: JSON.stringify({ prompt, byokGeminiKey }),
        timeoutMs: 60000, // 번역은 보통 몇 초 — 1분 넘게 답이 없으면 오류로 끝내고 다시 누를 수 있게 한다
      });

      if (!response.ok) {
        if (response.status === 429 && retryCount < 1) {
          await new Promise(resolve => setTimeout(resolve, 2000));
          return handleTranslate(retryCount + 1);
        }
        throw new Error(`AI service connection error (${response.status})`);
      }

      const data = await response.json();
      const jsonString = data.text.replace(/```json/g, '').replace(/```/g, '').trim();
      const result = JSON.parse(jsonString);

      if (result.type) {
        setInputType(result.type.toLowerCase() === 'word' ? 'W' : 'S');
      }
      if (result.difficulty) {
        setTranslationDifficulty(result.difficulty);
      } else {
        setTranslationDifficulty('basic');
      }

      // ── detectedLang 분기 판정 ──
      const rawDetected = (result.detectedLang || '').trim();
      const detectedIsValid = rawDetected && rawDetected !== 'other' && supportedCodes.includes(rawDetected);
      const isNative = !detectedIsValid || rawDetected === sourceLang;
      const inTargets = detectedIsValid && targetLangs.includes(rawDetected);
      const isCaseC = detectedIsValid && !isNative && !inTargets;

      // 감지 실패(숫자/이모지/식별불가)만 배너 표시 (진짜 감지 시도가 실패한 경우)
      setDetectionFailed(rawDetected === 'other');
      // 모든 카드에 부가 표시할 sourceLang 번역값 — 저장/재학습용
      // 케이스 A (감지 = sourceLang): 입력 텍스트 자체가 모국어 번역
      // 케이스 B/C: Gemini가 반환한 sourceTranslation
      setDetectedLang(isNative ? '' : rawDetected);
      setSourceTranslation(isNative ? inputText : (result.sourceTranslation || ''));

      const newTranslations = {};
      const newTips = {};
      const newProns = {};
      const newExamples = {};
      // targetLangs 순회 — 기존과 동일
      if (result.data) {
        targetLangs.forEach(langCode => {
          const entry = result.data[langCode];
          if (entry) {
            // Gemini가 rule을 무시하고 주입한 furigana/핀인 주석 제거 (보험)
            newTranslations[langCode] = stripAnnotations(entry.translation, langCode) || inputText;
            newProns[langCode] = entry.pronunciation;
            if (entry.example) {
              newExamples[langCode] = {
                example: stripAnnotations(entry.example, langCode),
                exampleTranslation: entry.exampleTranslation || '',
                examplePronunciation: entry.examplePronunciation || '',
              };
            }
          }
        });
      }
      // 케이스 C: 감지 언어 카드 데이터 병합 (targetLangs에 없는 새 카드)
      if (isCaseC && result.detectedLangData) {
        const entry = result.detectedLangData;
        newTranslations[rawDetected] = stripAnnotations(entry.translation, rawDetected) || inputText;
        newProns[rawDetected] = entry.pronunciation || '';
        if (entry.example) {
          newExamples[rawDetected] = {
            example: stripAnnotations(entry.example, rawDetected),
            exampleTranslation: entry.exampleTranslation || '',
            examplePronunciation: entry.examplePronunciation || '',
          };
        }
      }

      // tips 파싱 — 배열 인덱스로 targetLangs에 매핑 (키 없음 → 언어 연상 차단)
      if (Array.isArray(result.tips)) {
        targetLangs.forEach((langCode, i) => {
          newTips[langCode] = result.tips[i] || [];
        });
      } else if (result.tips && typeof result.tips === 'object') {
        // 폴백: Gemini가 객체로 응답한 경우 언어코드 키로 시도
        targetLangs.forEach(langCode => {
          newTips[langCode] = result.tips[langCode] || [];
        });
      } else if (result.data) {
        targetLangs.forEach(langCode => {
          if (result.data[langCode]?.tips) newTips[langCode] = result.data[langCode].tips;
        });
      }
      // 케이스 C: 감지 언어 tip 병합
      if (isCaseC) {
        newTips[rawDetected] = Array.isArray(result.detectedLangTip) ? result.detectedLangTip : [];
      }

      setTranslations(newTranslations);
      setLearningTips(newTips);
      setPronunciations(newProns);
      setTranslationExamples(newExamples);
      incrementTrialCard(); // 번역 클릭 누적 (분석용, 모든 tier에서 기록)
      incrementDailyGenerate('translation'); // 일일 분석용
      addAdPoints(3); // 풀 -3 (번역 생성 비용, Trial만 — Pro/Premium 무료 통과). 2026-06-23 1→3: 번역은 공용 캐시 불가한 1회성 비용이라 상향

    } catch (error) {
      console.error("번역 실패:", error);
      alert("An error occurred during translation. Please try again.");
    } finally {
      setIsTranslating(false);
      setIsGeneratingTips(false);
    }
  };

  // Video 탭에서 메모 전송 시 자동 번역 트리거
  const pendingTranslateRef = useRef(false);
  useEffect(() => {
    if (pendingTranslateRef.current && viewMode === 'translation' && inputText.trim()) {
      pendingTranslateRef.current = false;
      handleTranslate();
    }
  }, [viewMode, inputText]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    handleTranslate, pendingTranslateRef,
  };
}
