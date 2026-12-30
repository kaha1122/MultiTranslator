// 보관함에 카드 저장. (App.jsx 에서 옮김 — 2026-12-19)
//   App 안에 있던 코드를 글자 그대로 옮긴 것이라 동작은 같다. App 의 값은 인자로 받고, App 이 쓰는 것만 돌려준다.
import { db } from '../firebase/config';
import { collection, addDoc, serverTimestamp, query, getDocs, where, updateDoc, doc } from 'firebase/firestore';
import { getT } from '../utils/i18n';
import { assignNextCardSerial } from '../utils/cardSerial';
import { getLangName, getLangInfo } from '../config/languages';

export function useCardSaving({
  user, incrementSavedCard, byokGeminiKey, ensureAnonymousUser, incrementDailySave, canSpendPoints,
  setSavedCardIds, setViewMode, setFocusCardId, setLibraryBackTo, inputText, sourceLang,
  detectedLang, sourceTranslation, translations, learningTips, pronunciations, translationExamples,
  setSavedLangCodes, practiceResults, inputType, translationDifficulty,
}) {
  // --- 보관함 저장 로직 ---

  // Firebase Firestore에 실제 데이터를 저장하는 공통 함수
  const saveToFirebase = async (langCode) => {
    // Strategy A: 부팅 시점 백그라운드 사인인이 보통 끝나 있지만, race 케이스 대비
    const u = user || await ensureAnonymousUser();
    if (!u) {
      alert("Login required to use library.");
      return { status: "error" };
    }

    try {
      // 2026-05-07 v1.5.0: 카드 daily 한도 폐기 — 점수 차감(addAdPoints)이 단일 게이트.

      // 2. 중복 데이터 검사 쿼리
      const q = query(
        collection(db, "savedCards"),
        where("userId", "==", u.uid),
        where("langCode", "==", langCode),
        where("sourceText", "==", inputText)
      );

      const querySnapshot = await getDocs(q);
      // isDeleted: true 카드는 중복으로 처리하지 않음 → 삭제 후 재저장 가능하도록
      const activeDocs = querySnapshot.docs.filter(d => !d.data().isDeleted);
      if (activeDocs.length > 0) {
        // 이미 동일한 조건의 카드가 존재함
        return { status: "duplicate" };
      }

      // 2. 중복이 없을 경우 새로 저장
      const cardData = {
        userId: u.uid,
        userEmail: u.email,
        language: getLangName(langCode),
        langCode: langCode,
        sourceText: inputText,
        sourceLang: sourceLang, // 모국어 (UI 기준 언어)
        inputLang: detectedLang || sourceLang,   // AI 감지 언어 (폴백: sourceLang)
        inputType: inputType,   // [신규] 'W' (Word) 또는 'S' (Sentence)
        translatedText: translations[langCode],
        sourceTranslation: (langCode !== sourceLang && sourceTranslation) ? sourceTranslation : '',
        learningTip: learningTips[langCode] || [],
        pronunciation: pronunciations[langCode] || "",
        pronunciationScore: practiceResults[langCode]?.pronunciationScore || null,
        pronunciationAudioUrl: practiceResults[langCode]?.audioUrl || null,
        geminiKeySource: byokGeminiKey ? 'byok' : 'app', // 어떤 Gemini 키로 번역했는지
        sourceType: 'translation',
        difficulty: translationDifficulty,
        example: translationExamples[langCode]?.example || '',
        exampleTranslation: translationExamples[langCode]?.exampleTranslation || '',
        examplePronunciation: translationExamples[langCode]?.examplePronunciation || '',
        createdAt: serverTimestamp()
      };

      const serialNumber = await assignNextCardSerial(u.uid);
      const docRef = await addDoc(collection(db, "savedCards"), { ...cardData, serialNumber });
      incrementSavedCard(); // 저장 누적 카운터 증가 (Trial 한도 산정용)
      // 2026-06-07: 카드 저장 무과금 (학습 핵심 행동) — addAdPoints 제거
      return { status: "success", id: docRef.id };
    } catch (error) {
      console.error("저장 중 오류 발생:", error);
      return { status: "error" };
    }
  };

  // 별 버튼 저장 함수 — 저장 성공 시 목표 달성 점수면 daily progress 카운트
  const handleStarSave = async (langCode) => {
    if (!canSpendPoints(1, 'cardSave')) return; // 2026-06-16: 잔액<1 차단 + 포인트부족 모달
    const result = await saveToFirebase(langCode);
    if (result.status === "success") {
      setSavedLangCodes(prev => new Set([...prev, langCode]));
      setSavedCardIds(prev => ({ ...prev, [langCode]: result.id }));
      incrementDailySave();
      // 2026-06-14 #5: 저장 시 달성 카운트 제거 — Translation 통과 카운트는 onTargetAchieved(발음 통과)에서 처리.

      // Library로 이동하여 저장된 카드 포커스
      if (result.id) {
        setFocusCardId(result.id);
        setLibraryBackTo('translation');
        setViewMode('library');
      }
    } else if (result.status === "duplicate") {
      setSavedLangCodes(prev => new Set([...prev, langCode]));
    }
  };

  // 통역에서 내가 한 말의 번역문(상대 언어 문장)을 보관함에 저장한다. 원문(내 말)도 함께 남긴다.
  //   번역 탭 카드와 같은 모양(sourceType 'translation')이라 보관함에서 똑같이 보이고, origin 으로 통역에서 온 것만 구분한다.
  //   반환: { status: 'success' | 'duplicate' | 'blocked' | 'error', id? }
  const saveInterpreterCard = async ({ original, translated, fromLang, toLang, pronunciationScore = null }) => {
    const u = user || await ensureAnonymousUser();
    if (!u) { alert("Login required to use library."); return { status: 'error' }; }
    try {
      const dupQ = query(
        collection(db, "savedCards"),
        where("userId", "==", u.uid),
        where("langCode", "==", toLang),
        where("sourceText", "==", original)
      );
      const dupSnap = await getDocs(dupQ);
      const active = dupSnap.docs.find(d => !d.data().isDeleted);
      if (active) return { status: 'duplicate', id: active.id };
    } catch (e) { console.error("Interpreter duplicate check failed:", e); }

    if (!canSpendPoints(1, 'cardSave')) return { status: 'blocked' }; // 잔액<1 차단(중복 이후=신규 저장만)
    try {
      const serialNumber = await assignNextCardSerial(u.uid);
      const docRef = await addDoc(collection(db, "savedCards"), {
        userId: u.uid,
        userEmail: u.email,
        language: getLangName(toLang),
        langCode: toLang,
        sourceText: original,
        sourceLang,
        inputLang: fromLang,
        inputType: 'S',
        translatedText: translated,
        sourceTranslation: original,
        learningTip: [],
        pronunciation: '',
        pronunciationScore,
        pronunciationAudioUrl: null,
        geminiKeySource: byokGeminiKey ? 'byok' : 'app',
        sourceType: 'translation',
        origin: 'interpreter',
        difficulty: 'basic',
        serialNumber,
        createdAt: serverTimestamp(),
      });
      incrementSavedCard();
      incrementDailySave(); // 저장 포인트(무료 회원 1점)는 여기서 빠진다 — 다른 카드 저장과 같은 규칙
      return { status: 'success', id: docRef.id };
    } catch (error) {
      console.error("Interpreter 카드 저장 오류:", error);
      return { status: 'error' };
    }
  };

  // 저장된 카드의 발음 점수를 고친다(통역 화면에서 저장한 뒤 다시 따라 말했을 때).
  const updateCardScore = async (id, score) => {
    if (!id || score == null) return;
    try { await updateDoc(doc(db, "savedCards", id), { pronunciationScore: score }); }
    catch (error) { console.error("Failed to update pronunciation score:", error); }
  };

  // 5. Video 탭 문장을 Library에 저장하는 함수 (다국어 지원)
  const saveVideoCard = async (sentenceText, videoTitle, langCode, pronunciationScore = null) => {
    const u = user || await ensureAnonymousUser();
    if (!u) { alert(getT(sourceLang, 'video.loginRequired')); return; }
    if (!canSpendPoints(1, 'cardSave')) return; // 2026-06-16: 잔액<1 차단 + 포인트부족 모달
    const langInfo = getLangInfo(langCode);
    try {
      const serialNumber = await assignNextCardSerial(u.uid);
      const docRef = await addDoc(collection(db, "savedCards"), {
        userId: u.uid,
        userEmail: u.email,
        sourceText: sentenceText,
        translatedText: sentenceText,
        langCode,
        language: langInfo?.name || langCode,
        inputLang: langCode,
        inputType: 'S',
        sourceLang,
        sourceType: 'translation',
        articleTitle: videoTitle,
        learningTip: [],
        pronunciation: '',
        pronunciationScore,
        serialNumber,
        createdAt: serverTimestamp(),
      });
      incrementSavedCard();
      incrementDailySave();
      // 2026-06-14 #5: 저장은 학습 완료 아님 — 달성 카운트 제거(발음 통과에서만 증가)
    } catch (error) {
      console.error("Video 카드 저장 오류:", error);
    }
  };

  // 6. Scene 카드를 Library에 저장하는 함수
  const saveSceneCard = async ({ sentence, translation, langCode, scene, category = 'locations', sceneHint, learningTip, pronunciationScore = null, difficulty = 'basic', selectedEmotion = '', interactionType = '', sourceType = 'scene' }) => {
    const u = user || await ensureAnonymousUser();
    if (!u) { alert(getT(sourceLang, 'scene.loginRequired')); return; }
    // 중복 체크: 같은 문장이 이미 저장되어 있으면 기존 ID 반환
    try {
      const dupQ = query(
        collection(db, "savedCards"),
        where("userId", "==", u.uid),
        where("translatedText", "==", sentence),
        where("sourceType", "==", sourceType)
      );
      const dupSnap = await getDocs(dupQ);
      const active = dupSnap.docs.find(d => !d.data().isDeleted);
      if (active) return null; // 이미 저장됨 → 중복 방지
    } catch (e) { console.error("Scene duplicate check failed:", e); }

    if (!canSpendPoints(1, 'cardSave')) return null; // 2026-06-16: 잔액<1 차단(중복 이후=신규 저장만)
    const langInfo = getLangInfo(langCode);
    try {
      const serialNumber = await assignNextCardSerial(u.uid);
      const docRef = await addDoc(collection(db, "savedCards"), {
        userId: u.uid,
        userEmail: u.email,
        sourceText: sceneHint || scene || '',
        translatedText: sentence,
        langCode,
        language: langInfo?.name || langCode,
        inputLang: langCode,
        inputType: 'S',
        sourceLang,
        sourceType,
        difficulty,
        scene,
        category,
        learningTip: learningTip ? [{ type: 'tip', content: learningTip }] : [],
        pronunciation: '',
        pronunciationScore,
        selectedEmotion,
        interactionType,
        serialNumber,
        createdAt: serverTimestamp(),
      });
      incrementSavedCard();
      incrementDailySave();
      // 2026-06-14 #5: 카드 저장은 '학습 완료/달성' 아님 — 일일 목표 카운트는 발음 통과
      //   (handleTopicPass / handleTargetAchieved)에서만 증가. 저장 시 달성 카운트 제거.
      return docRef.id;
    } catch (error) {
      console.error("Scene 카드 저장 오류:", error);
      return null;
    }
  };

  // 2026-06-15: Listening 지문 전체를 Library 카드로 저장 (inputType:'L', sourceType:'listening').
  //   고급 사용자가 생성된 지문을 지속 학습하도록. Library는 passageData 로 ListeningPassageView 동일 렌더.
  //   반환: true=저장/이미저장, false=실패.
  const savePassageCard = async ({ title, titleTranslation, text, pronunciation, translation, sentences = [], passageType = 'essay', langCode, level = 'basic', categoryId = '', topicId = '' }) => {
    const u = user || await ensureAnonymousUser();
    if (!u) { alert(getT(sourceLang, 'scene.loginRequired')); return false; }
    if (!text) return false;
    // 중복 체크 — 같은 지문(text) 이 이미 저장돼 있으면 별표 채움 유지(재저장 skip)
    try {
      const dupQ = query(
        collection(db, "savedCards"),
        where("userId", "==", u.uid),
        where("translatedText", "==", text),
        where("sourceType", "==", "listening")
      );
      const dupSnap = await getDocs(dupQ);
      const active = dupSnap.docs.find(d => !d.data().isDeleted && d.data().inputType === 'L');
      if (active) return true;
    } catch (e) { console.error("Passage duplicate check failed:", e); }

    if (!canSpendPoints(1, 'cardSave')) return false; // 2026-06-16: 잔액<1 차단(중복 이후=신규 저장만)
    const langInfo = getLangInfo(langCode);
    try {
      const serialNumber = await assignNextCardSerial(u.uid);
      await addDoc(collection(db, "savedCards"), {
        userId: u.uid,
        userEmail: u.email,
        translatedText: text,           // 검색·중복키
        sourceText: title || '',
        title: title || '',
        langCode,
        language: langInfo?.name || langCode,
        inputLang: langCode,
        inputType: 'L',                 // L = Listening 지문
        sourceLang,
        sourceType: 'listening',
        difficulty: level,
        categoryId,
        topicId,
        // ListeningPassageView 재구성용 전체 지문 데이터
        passageData: {
          title: title || '',
          titleTranslation: titleTranslation || '',
          text,
          pronunciation: pronunciation || '',
          translation: translation || '',
          sentences: Array.isArray(sentences) ? sentences : [],
          passageType,
        },
        pronunciationScore: null,
        serialNumber,
        createdAt: serverTimestamp(),
      });
      incrementSavedCard();
      incrementDailySave();
      return true;
    } catch (error) {
      console.error("지문 카드 저장 오류:", error);
      return false;
    }
  };

  // 6.5. Free Talking 메시지를 Library에 저장 (sourceType='conversation_message') — saveSceneCard 패턴 차용
  const saveConversationMessage = async ({ message, langCode, sourceLang: srcLang, scene, category = 'locations', difficulty = 'basic', speechStyle, scenarioMeta, pronunciationScore = null }) => {
    const u = user || await ensureAnonymousUser();
    if (!u) { alert(getT(sourceLang, 'scene.loginRequired')); return; }
    const sentence = message?.fullText || message?.text || '';
    if (!sentence) return null;
    try {
      const dupQ = query(
        collection(db, "savedCards"),
        where("userId", "==", u.uid),
        where("translatedText", "==", sentence),
        where("sourceType", "==", "conversation_message")
      );
      const dupSnap = await getDocs(dupQ);
      const active = dupSnap.docs.find(d => !d.data().isDeleted);
      if (active) return null;
    } catch (e) { console.error("ConversationMessage duplicate check failed:", e); }

    const langInfo = getLangInfo(langCode);
    try {
      const serialNumber = await assignNextCardSerial(u.uid);
      const docRef = await addDoc(collection(db, "savedCards"), {
        userId: u.uid,
        userEmail: u.email,
        sourceText: message?.scene_hint || scenarioMeta?.scene_summary_en || scene || '',
        translatedText: sentence,
        langCode,
        language: langInfo?.name || langCode,
        inputLang: langCode,
        inputType: 'C',  // C = Conversation
        sourceLang: srcLang || sourceLang,
        sourceType: 'conversation_message',
        conversationRole: message?.role || 'ai',  // 'user_auto' | 'user_free' | 'ai'
        difficulty,
        speechStyle: speechStyle || '',
        scene,
        category,
        responderRole: scenarioMeta?.responder_role || '',
        learningTip: message?.learning_tip ? [{ type: 'tip', content: message.learning_tip }] : [],
        pronunciation: message?.pronunciation || '',
        pronunciationScore,
        selectedEmotion: message?.selected_emotion || '',
        interactionType: message?.interaction_type || '',
        serialNumber,
        createdAt: serverTimestamp(),
      });
      incrementSavedCard();
      incrementDailySave();
      // 2026-06-14 #5: 카드 저장은 '학습 완료/달성' 아님 — 일일 목표 카운트는 발음 통과
      //   (handleTopicPass / handleTargetAchieved)에서만 증가. 저장 시 달성 카운트 제거.
      return docRef.id;
    } catch (error) {
      console.error("ConversationMessage 카드 저장 오류:", error);
      return null;
    }
  };

  // 6.6. Free Talking 세션 종료 후 핵심 표현 일괄 저장 (saveConversationMessage 패턴 차용)
  // selectedPhrases: [{phrase, translation, why_useful, source_role, pronunciation}]
  // sourceType='conversation_summary' 로 분리 (개별 메시지 저장과 구분)
  const saveConversationSummaryPhrases = async ({ selectedPhrases, langCode, sourceLang: srcLang, scene, category = 'locations', difficulty = 'basic', speechStyle, scenarioMeta }) => {
    console.log('[SaveSummary] start:', { count: selectedPhrases?.length, phrases: selectedPhrases?.map(p => p?.phrase) });
    const u = user || await ensureAnonymousUser();
    if (!u) {
      console.error('[SaveSummary] no user — aborting');
      alert(getT(sourceLang, 'scene.loginRequired'));
      return { saved: 0, skipped: 0, errors: ['no-user'] };
    }
    // 2026-05-07 v1.5.0: 카드 daily 한도 폐기 — 점수 차감(addAdPoints)이 단일 게이트.
    const langInfo = getLangInfo(langCode);
    let saved = 0, skipped = 0;
    const errors = [];
    // 2026-05-07 v1.5.0: 카드 daily 한도 폐기 — 점수 시스템(addAdPoints) 단일 게이트.
    //   루프 도중 한도 체크 제거. addAdPoints(1) 가 0점 도달 시 광고 트리거로 자연 차단.
    for (const p of selectedPhrases) {
      const phrase = (p?.phrase || '').trim();
      if (!phrase) { console.warn('[SaveSummary] empty phrase, skipping'); skipped += 1; continue; }

      console.log('[SaveSummary] processing:', phrase);

      // 중복 체크 (분리된 try — query 실패 시 swallow 하지 않고 저장은 시도)
      let isDuplicate = false;
      try {
        const dupQ = query(
          collection(db, "savedCards"),
          where("userId", "==", u.uid),
          where("translatedText", "==", phrase),
          where("sourceType", "==", "conversation_summary")
        );
        const dupSnap = await getDocs(dupQ);
        const active = dupSnap.docs.find(d => !d.data().isDeleted);
        if (active) {
          console.log('[SaveSummary] duplicate found, skipping:', phrase, 'existingId:', active.id);
          isDuplicate = true;
        }
      } catch (dupErr) {
        // dup 체크 실패는 swallow — 저장은 시도 (Firestore index 미등록 시에도 진행)
        console.warn('[SaveSummary] dup check failed (continuing to save anyway):', dupErr?.message);
      }
      if (isDuplicate) { skipped += 1; errors.push(`dup:${phrase.slice(0, 30)}`); continue; }

      // 실제 저장
      try {
        const serialNumber = await assignNextCardSerial(u.uid);
        const docRef = await addDoc(collection(db, "savedCards"), {
          userId: u.uid,
          userEmail: u.email,
          sourceText: p.why_useful || scenarioMeta?.scene_summary_en || scene || '',
          translatedText: phrase,
          langCode,
          language: langInfo?.name || langCode,
          inputLang: langCode,
          inputType: 'C',
          sourceLang: srcLang || sourceLang,
          sourceType: 'conversation_summary',
          conversationRole: p.source_role === 'partner' ? 'ai' : 'user_free',
          difficulty,
          speechStyle: speechStyle || '',
          scene,
          category,
          responderRole: scenarioMeta?.responder_role || '',
          learningTip: p.why_useful ? [{ type: 'tip', content: p.why_useful }] : [],
          pronunciation: p.pronunciation || '',
          pronunciationScore: null,
          selectedEmotion: '',
          interactionType: '',
          serialNumber,
          createdAt: serverTimestamp(),
        });
        console.log('[SaveSummary] saved OK:', phrase, 'docId:', docRef.id);
        saved += 1;
        incrementSavedCard();
        incrementDailySave();
        // 2026-06-07: 카드 저장 무과금 (학습 핵심 행동) — addAdPoints 제거
      } catch (e) {
        console.error('[SaveSummary] save FAILED for phrase:', phrase, 'error:', e?.code, e?.message, e);
        skipped += 1;
        errors.push(`save:${e?.code || e?.message || 'unknown'}`);
      }
    }
    console.log('[SaveSummary] final:', { saved, skipped, errors });
    return { saved, skipped, errors };
  };

  // 7. Vocab 카드를 Library에 저장하는 함수
  const saveVocabCard = async ({ word, meaning, example, exampleTranslation, examplePronunciation, pronunciation, learningTip, langCode, topic, categoryId = 'custom', topicId = 'custom', difficulty = 'basic', pronunciationScore = null, sourceType = 'vocab' }) => {
    const u = user || await ensureAnonymousUser();
    if (!u) { alert(getT(sourceLang, 'scene.loginRequired')); return; }
    // 중복 체크: 같은 단어가 이미 저장되어 있으면 기존 ID 반환 (2026-05-18 fix)
    // 옛 코드는 dup 발견 시 null 반환 → VocabTab.handleSave가 silent fail로 처리되어
    // 사용자 입장에서 "별표 눌렀는데 반응 없음" 사고 (5장 중 첫째 카드 자주 발생).
    // 코멘트 의도대로 기존 cardId 반환 + 새 점수 있으면 갱신(최신 실력 반영).
    try {
      const dupQ = query(
        collection(db, "savedCards"),
        where("userId", "==", u.uid),
        where("translatedText", "==", word),
        where("sourceType", "==", sourceType)
      );
      const dupSnap = await getDocs(dupQ);
      const active = dupSnap.docs.find(d => !d.data().isDeleted);
      if (active) {
        if (pronunciationScore != null) {
          try { await updateDoc(active.ref, { pronunciationScore }); }
          catch (e) { console.error('Vocab dup score update failed:', e); }
        }
        return active.id; // 기존 cardId — VocabTab이 별표 채움 + onNavigateToLibrary 작동
      }
    } catch (e) { console.error("Vocab duplicate check failed:", e); }

    if (!canSpendPoints(1, 'cardSave')) return null; // 2026-06-16: 잔액<1 차단(중복 이후=신규 저장만)
    const langInfo = getLangInfo(langCode);
    try {
      const serialNumber = await assignNextCardSerial(u.uid);
      const docRef = await addDoc(collection(db, "savedCards"), {
        userId: u.uid,
        userEmail: u.email,
        sourceText: meaning,          // 뜻 (모국어)
        sourceTranslation: meaning,   // 단어 밑 번역(Library 렌더용) — sourceText 와 동일 값, 필드명 정합
        translatedText: word,         // 단어 (학습 언어)
        langCode,
        language: langInfo?.name || langCode,
        inputLang: langCode,
        inputType: 'W',               // 단어
        sourceLang,
        sourceType,
        difficulty,
        categoryId,
        topicId,
        scene: topic || '',
        learningTip: learningTip || [],
        example: example || '',
        exampleTranslation: exampleTranslation || '',
        examplePronunciation: examplePronunciation || '',
        pronunciation: pronunciation || '',
        pronunciationScore,
        serialNumber,
        createdAt: serverTimestamp(),
      });
      incrementSavedCard();
      incrementDailySave();
      // 2026-06-14 #5: 카드 저장은 '학습 완료/달성' 아님 — 일일 목표 카운트는 발음 통과
      //   (handleTopicPass / handleTargetAchieved)에서만 증가. 저장 시 달성 카운트 제거.
      return docRef.id;
    } catch (error) {
      console.error("Vocab 카드 저장 오류:", error);
      return null;
    }
  };


  return {
    handleStarSave, saveVideoCard, saveSceneCard, savePassageCard, saveConversationMessage,
    saveConversationSummaryPhrases, saveVocabCard, saveInterpreterCard, updateCardScore,
  };
}
