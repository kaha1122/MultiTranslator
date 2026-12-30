import { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Play, Mic, MicOff, RotateCcw, Award, CheckCircle, AlertCircle, Star, Flag, Volume2 } from 'lucide-react';
import { useAudioRecorder } from '../hooks/useAudioRecorder';
import { useAuth } from '../context/AuthContext';
import PronunciationAssessment from './PronunciationAssessment';
import { playAlertSound, playSuccessSound, playStarSound } from '../utils/soundEffects';
import { useT, tTag } from '../utils/i18n';
import { fetchWithTimeout } from '../utils/authFetch';
import { db } from '../firebase/config';
import { getLangName } from '../config/languages';
import { doc, updateDoc } from 'firebase/firestore';
import './TranslationCard.css';

// ── 어노테이션 헬퍼 ──────────────────────────────────────────────
function escapeRegex(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function AnnotatedText({ text, annotations }) {
    if (!annotations?.length || !text) return <>{text}</>;
    let parts = [{ t: text, ann: null }];
    for (const ann of annotations) {
        if (!ann.matchText) continue;
        const re = new RegExp(`(${escapeRegex(ann.matchText)})`, 'gi');
        parts = parts.flatMap(p => {
            if (p.ann !== null) return [p];
            return p.t.split(re).filter(Boolean).map(chunk => ({
                t: chunk,
                ann: re.test(chunk) ? ann.type : null,
            }));
        });
    }
    return (
        <>
            {parts.map((p, i) =>
                p.ann ? <strong key={i} className={`ann-${p.ann}`}>{p.t}</strong> : p.t
            )}
        </>
    );
}

// ── TTS·발음연습 길이 한도 (언어별) — App.jsx가 "번역 묶음 그룹 판정"에 재사용 ──
// 글자당 정보량이 큰 CJK(한·일·중)는 100자, 그 외(영어 등 Latin/Cyrillic)는 150자.
export const CJK_TTS_LANGS = new Set(['ko', 'ja', 'zh-CN', 'zh-TW']);
export const getTtsCharLimit = (langCode) => (CJK_TTS_LANGS.has(langCode) ? 100 : 150);

const TranslationCard = ({
    language,
    langCode,
    sourceLangCode,
    fullLanguage,
    text,
    pronunciation,
    learningTip,
    badgeColor,
    badgeTextColor,
    onSpeak,
    onSave,
    isSaved,
    onPracticeResult,
    onTrialLimitReached,
    onPronSuccess,
    onTargetAchieved,   // Library 전용 + Translation 탭 이미저장 카드
    onBookmarkPrompt,   // 비Library 탭 미저장 카드 전용 (score, saveFn) => void
    savedCardId,        // Translation 탭에서 저장 후 받은 Firestore docId
    isLibraryView,
    targetGoal = 60,
    // 메모 & 어노테이션 (Library에서만 사용)
    cardId,
    memos = [],
    annotations = [],
    userNotes = [],
    onMemoUpdate,
    // 카드 일련번호 (Library에서 전달)
    cardNumber,
    // Library 중요 마크
    starred = false,
    onToggleStarred,
    // Library에서 외부적으로 팝업 열기/닫기 제어
    memoPopupOpen = false,
    onMemoClose,
    // 2026-06-16: 본문 슬롯 — 제공 시 문장 본문/발음연습/팁 대신 이 노드를 렌더(헤더·Flag·메모·CSS 공유).
    //   Listening 지문 카드를 TranslationCard chrome 으로 통일하기 위함.
    bodySlot = null,
    // Vocab 예문 (Library에서 vocab 카드 표시 시)
    example = '',
    exampleTranslation = '',
    examplePronunciation = '',
    // 예문 TTS 재생용 (text, langCode) => void
    onSpeakText,
    // Scene 태그
    selectedEmotion = '',
    interactionType = '',
    // 감지 카드에만 표시되는 sourceLang 부가 번역 (Translate 탭 B·C 케이스)
    sourceTranslation = '',
    // 같은 번역 묶음(다중언어) 중 어느 하나라도 길이 초과면 true → 이 카드도 함께 막음
    groupTooLong = false,
}) => {
    const t = useT(sourceLangCode);
    const { byokGeminiKey, user: currentUser } = useAuth();

    // ── 메모 팝업 상태 ──
    const [showMemoPopup, setShowMemoPopup] = useState(false);
    const [memoTab, setMemoTab] = useState('ai'); // 'ai' | 'note'
    const [memoInput, setMemoInput] = useState('');
    const [noteInput, setNoteInput] = useState('');
    const [isMemoLoading, setIsMemoLoading] = useState(false);
    const [lastResponse, setLastResponse] = useState(null);
    // 낙관적 업데이트용 pending 목록
    const [pendingMemos, setPendingMemos] = useState([]);
    const [pendingNotes, setPendingNotes] = useState([]);
    const memoInputRef = useRef(null);
    const noteInputRef = useRef(null);

    // Firestore 반영 후 pending 제거
    //   걸러 낸 것이 없으면 같은 배열을 그대로 돌려준다. 새 배열을 돌려주면 값이 같아도 다시 그리고,
    //   memos·userNotes 를 안 넘기는 화면(기본값 [] 가 그릴 때마다 새로 생김)에서는 그게 이 effect 를 또 돌려
    //   카드가 떠 있는 동안 끝없이 다시 그려졌다(2026-03-06 이후, 번역 탭·보관함 — 2026-12-30 발견).
    useEffect(() => {
        setPendingMemos(prev => {
            const next = prev.filter(pm => !(memos || []).some(m => m.createdAt === pm.createdAt));
            return next.length === prev.length ? prev : next;
        });
    }, [memos]);
    useEffect(() => {
        setPendingNotes(prev => {
            const next = prev.filter(pn => !(userNotes || []).some(n => n.createdAt === pn.createdAt));
            return next.length === prev.length ? prev : next;
        });
    }, [userNotes]);

    // 카드에 실제 표시할 목록 (prop + pending)
    const displayMemos = [...(memos || []), ...pendingMemos];
    const displayNotes = [...(userNotes || []), ...pendingNotes];

    // ── 단어 ↔ 예문 발음 연습 토글 (example이 있는 카드만) ──
    const [practiceMode, setPracticeMode] = useState('word'); // 'word' | 'example'
    const practiceText = (practiceMode === 'example' && example) ? example : text;

    // ── TTS·발음연습 길이 가드 (언어별 + 그룹) ──
    // 카드 목적상 긴 문장은 듣기·발음 연습 모두 부적합 + Azure 합성 비용↑.
    // 자신이 한도 초과거나, 같은 번역 묶음에서 어느 하나라도 초과(groupTooLong)면 함께 막는다.
    //   (다중언어: 같은 내용이라도 CJK는 글자수가 적어 한도 안에 들 수 있어, 그룹 판정으로 일괄 차단)
    const ttsCharLimit = getTtsCharLimit(langCode);
    const ttsTooLong = groupTooLong || (text || '').length > ttsCharLimit;              // 헤더 재생(본문 합성)
    const practiceTooLong = groupTooLong || (practiceText || '').length > ttsCharLimit; // 발음 연습(연습 대상)

    const {
        isRecording,
        isAnalyzing,
        assessmentResult,
        coachTip,
        coachLoading,
        errorMsg,
        saveMessage,
        micDenied,
        openAppSettings,
        startRecording,
        stopRecording,
        resetAssessment,
    } = useAudioRecorder(practiceText, langCode, sourceLangCode, onTrialLimitReached, onPronSuccess);

    const handleModeChange = (mode) => {
        if (mode === practiceMode) return;
        resetAssessment();
        setPracticeMode(mode);
    };

    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => {
        if (assessmentResult && onPracticeResult) {
            onPracticeResult(langCode, assessmentResult);
        }
    }, [assessmentResult, langCode]);

    // ── 외부(Library)에서 memoPopupOpen prop으로 팝업 열기 ──
    useEffect(() => {
        if (memoPopupOpen) {
            setShowMemoPopup(true);
            setMemoTab('ai');
            setLastResponse(null);
            setMemoInput('');
            setNoteInput('');
            setTimeout(() => memoInputRef.current?.focus(), 80);
        }
    }, [memoPopupOpen]);

    // ── 팝업 닫기 ──
    const closePopup = () => {
        if (isMemoLoading) return;
        setShowMemoPopup(false);
        setMemoInput('');
        setNoteInput('');
        setLastResponse(null);
        setMemoTab('ai');
        onMemoClose?.();
    };

    // ── Gemini AI 메모 호출 ──
    const callGeminiMemo = async (query) => {
        const srcName = getLangName(sourceLangCode);
        const tipText = Array.isArray(learningTip)
            ? learningTip.map(t => (t && typeof t === 'object') ? (t.content || '') : String(t || '')).join(' ')
            : (learningTip || '');

        const prompt = `You are a language learning assistant helping a student.
The student is studying this card:
- Target sentence: "${text}" (${langCode})
- Learning context (for reference only): "${tipText}"

The student asks: "${query}"

IMPORTANT: Answer the student's actual question directly in ${srcName}.
If the question is unrelated to the card content, answer it as a general language question.
Do NOT force a connection to the card content.

Answer in ${srcName}, exactly 2 lines:
① [Core meaning or explanation — 1 sentence]
② [Example sentence or usage tip — 1 sentence]
Return only these 2 lines.`;

        const SERVER_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';
        const idToken = await currentUser?.getIdToken();
        const res = await fetchWithTimeout(`${SERVER_URL}/api/translate-memo`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(idToken && { Authorization: `Bearer ${idToken}` }) },
            body: JSON.stringify({ prompt, byokGeminiKey }),
            timeoutMs: 60000,
        });
        const data = await res.json();
        if (!res.ok) {
            throw new Error(data.error?.message || `API 오류 (${res.status})`);
        }
        return data.text;
    };

    // ── AI Q/A 제출 ──
    const handleMemoSubmit = async () => {
        const query = memoInput.trim();
        if (!query || isMemoLoading) return;
        setMemoInput('');
        setLastResponse(null);
        setIsMemoLoading(true);
        try {
            const response = await callGeminiMemo(query);
            const memoEntry = { query, response, createdAt: new Date().toISOString() };
            const newMemos = [...(memos || []), memoEntry];
            setPendingMemos(prev => [...prev, memoEntry]);
            if (cardId) {
                await updateDoc(doc(db, "savedCards", cardId), { memos: newMemos });
            }
            onMemoUpdate?.(newMemos, annotations, userNotes);
            setLastResponse({ query, text: response });
        } catch (e) {
            console.error('Memo failed:', e);
            setLastResponse({ query, text: `❌ 오류: ${e.message || '다시 시도해 주세요.'}` });
        } finally {
            setIsMemoLoading(false);
        }
    };

    // ── 내 메모(노트) 저장 ──
    const handleNoteSubmit = async () => {
        const text = noteInput.trim();
        if (!text) return;
        const noteEntry = { text, createdAt: new Date().toISOString() };
        const newNotes = [...(userNotes || []), noteEntry];
        setNoteInput('');
        setPendingNotes(prev => [...prev, noteEntry]);
        if (cardId) {
            await updateDoc(doc(db, "savedCards", cardId), { userNotes: newNotes });
        }
        onMemoUpdate?.(memos, annotations, newNotes);
    };

    const prevAnalyzing = useRef(isAnalyzing);
    useEffect(() => {
        if (prevAnalyzing.current && !isAnalyzing && assessmentResult) {
            const score = assessmentResult.pronunciationScore || 0;
            if (score >= targetGoal) {
                playSuccessSound();
                if (isLibraryView) {
                    // Library: 카드 ID 기반으로 바로 카운트
                    onTargetAchieved?.(`library-${cardId}`);
                } else if (isSaved && savedCardId) {
                    // Translation 탭 — 이미 저장된 카드: docId 기반으로 바로 카운트
                    onTargetAchieved?.(`library-${savedCardId}`);
                } else if (!isSaved) {
                    // 비Library 미저장: 북마크 안내 팝업 표시
                    onBookmarkPrompt?.(score);
                }
            } else {
                playAlertSound();
            }
        }
        prevAnalyzing.current = isAnalyzing;
    }, [isAnalyzing, assessmentResult, targetGoal]); // eslint-disable-line react-hooks/exhaustive-deps

    const handleStarClick = (e) => {
        e.stopPropagation();
        if (isSaved) return;
        playStarSound();
        onSave?.();
    };

    return (
        <div className="translation-card">
            {/* 카드 상단: 언어 정보, 별 저장 버튼, 읽기 버튼 */}
            {/* 지문(bodySlot) 카드는 헤더 항목을 좌측으로 모아 우측에 지문 재생 컨트롤(절대배치)이 들어갈 자리를 비운다 */}
            <div className={`card-header${bodySlot ? ' card-header-passage' : ''}`}>
                {/* 좌측 클러스터: No · 2자리 언어코드 · Flag — 1줄 정렬(우측 액션과 space-between 분리) */}
                <div className="card-header-left">
                    {cardNumber != null && (
                        <span className="card-number-badge">No{cardNumber}</span>
                    )}
                    <span
                        className="language-badge"
                        style={{ backgroundColor: badgeColor, color: badgeTextColor }}
                    >
                        {fullLanguage || language}
                    </span>

                    {/* Library 중요 마크 */}
                    {isLibraryView && onToggleStarred && (
                        <button
                            className="lib-flag-btn"
                            onClick={(e) => { e.stopPropagation(); onToggleStarred(); }}
                            style={{ background: 'none', border: 'none', cursor: 'pointer', padding: 0, display: 'flex', alignItems: 'center', transition: 'transform 0.2s' }}
                        >
                            <Flag size={20} fill={starred ? '#f59e0b' : 'none'} color={starred ? '#f59e0b' : '#d1d5db'} />
                        </button>
                    )}
                </div>

                <div className="card-header-actions">
                    {!isLibraryView && (
                        <button
                            className={`card-star-btn ${isSaved ? 'saved' : ''}`}
                            onClick={handleStarClick}
                            disabled={isSaved}
                            title="Save to Library"
                        >
                            <Star size={22} fill={isSaved ? '#facc15' : 'none'} color={isSaved ? '#facc15' : '#94a3b8'} />
                        </button>
                    )}
                    {/* 지문 슬롯(bodySlot)이면 본문에 자체 재생이 있으므로 헤더 재생버튼 숨김 */}
                    {!bodySlot && (
                        <button
                            className="speak-button"
                            onClick={(e) => { e.stopPropagation(); if (ttsTooLong) return; onSpeak(); }}
                            disabled={ttsTooLong}
                            title={ttsTooLong ? t('card.ttsTooLong') : 'Listen'}
                            aria-label={ttsTooLong ? t('card.ttsTooLong') : 'Listen'}
                            style={ttsTooLong ? { opacity: 0.4, cursor: 'not-allowed' } : undefined}
                        >
                            <Play size={22} fill="white" stroke="white" />
                        </button>
                    )}
                </div>
            </div>

            {bodySlot ? (
                <div className="card-body" style={{ paddingTop: 4 }}>{bodySlot}</div>
            ) : (<>
            {/* Scene 태그 (emotion / interaction type) */}
            {(interactionType || selectedEmotion) && (
                <div className="scene-tag-row" style={{ padding: '0 14px', marginTop: -2 }}>
                    {interactionType && (
                        <span className="scene-action-tag">{tTag(t, 'tags.action', interactionType)}</span>
                    )}
                    {selectedEmotion && (
                        <span className="scene-emotion-tag">{tTag(t, 'tags.emotion', selectedEmotion)}</span>
                    )}
                </div>
            )}

            {/* 카드 본문: 번역 문장과 기본 발음 가이드 */}
            <div className="card-body">
                <p className={`translated-text font-${langCode}`}>
                    {text || '...'}
                </p>
                {sourceTranslation && (
                    <p className={`source-translation-text font-${sourceLangCode}`}>
                        {sourceTranslation}
                    </p>
                )}
                {pronunciation && !assessmentResult && (
                    <p className={`pronunciation-text font-${langCode}`}>
                        {pronunciation}
                    </p>
                )}
            </div>

            {/* Vocab 예문 — 발음 토글 위에 표시 (VocabTab과 동일 위치) */}
            {example && (
                <div className="card-example-section">
                    <span className="tip-label">EXAMPLE</span>
                    <div className="card-example-box">
                        <p className={`card-example-text font-${langCode}`}>
                            {example}
                            <button
                                style={{
                                    background: 'none', border: 'none', cursor: 'pointer',
                                    color: '#64748b', padding: '0 0 0 6px', verticalAlign: 'middle'
                                }}
                                onClick={(e) => { e.stopPropagation(); onSpeakText?.(example, langCode); }}
                            >
                                <Volume2 size={14} />
                            </button>
                        </p>
                        {examplePronunciation && (
                            <p className={`card-example-pron font-${langCode}`}>{examplePronunciation}</p>
                        )}
                        {exampleTranslation && (
                            <p className={`card-example-trans font-${sourceLangCode}`}>{exampleTranslation}</p>
                        )}
                    </div>
                </div>
            )}

            <div className="section-divider"></div>

            {/* 발음 연습 섹션 */}
            <div className="practice-section">
                <div className="section-header">
                    <span className="section-label">PRONUNCIATION</span>
                    {assessmentResult && (
                        <div className="score-badge">
                            <Award size={14} />
                            {assessmentResult.pronunciationScore}Pt
                        </div>
                    )}
                </div>

                {/* 단어 ↔ 예문 토글 (example이 있는 카드만) */}
                {example && (
                    <div className="vocab-pron-toggle">
                        <span className={`vocab-pron-toggle-label ${practiceMode === 'word' ? 'active' : ''}`}>{t('vocab.practiceWord')}</span>
                        <button
                            className={`vocab-pron-toggle-track ${practiceMode === 'example' ? 'on' : ''}`}
                            onClick={() => handleModeChange(practiceMode === 'word' ? 'example' : 'word')}
                            disabled={isRecording || isAnalyzing}
                        >
                            <span className="vocab-pron-toggle-thumb" />
                        </button>
                        <span className={`vocab-pron-toggle-label ${practiceMode === 'example' ? 'active' : ''}`}>{t('vocab.practiceExample')}</span>
                    </div>
                )}

                <div className="practice-content">
                    {/* 연습 대상 텍스트 미리보기 */}
                    <p className={`vocab-pron-target font-${langCode}`}>
                        {practiceText}
                    </p>

                    {!assessmentResult && !isAnalyzing && !isRecording && (
                        <p className="practice-placeholder">{practiceTooLong ? t('card.ttsTooLong') : t('card.practicePrompt')}</p>
                    )}
                    {isRecording && <p className="recording-status">{t('card.recording')}</p>}
                    {isAnalyzing && <p className="analyzing-status">{t('card.analyzing')}</p>}

                    {errorMsg && (
                        <div className="error-message" style={{ color: '#ef4444', fontSize: '0.875rem', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px', marginTop: '8px' }}>
                            <span style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                                <AlertCircle size={14} />
                                {errorMsg}
                            </span>
                            {micDenied && window.Capacitor?.isNativePlatform?.() && (
                                <button onClick={openAppSettings} style={{ background: 'none', border: '1px solid #6366f1', color: '#6366f1', borderRadius: '8px', padding: '4px 12px', fontSize: '0.78rem', fontWeight: 600, cursor: 'pointer', marginTop: '4px' }}>
                                    {t('errors.openSettings')}
                                </button>
                            )}
                        </div>
                    )}

                    {saveMessage && !isAnalyzing && (
                        <div className="save-message" style={{ color: '#10b981', fontSize: '0.875rem', display: 'flex', alignItems: 'center', gap: '4px', marginTop: '8px', justifyContent: 'center', fontWeight: 'bold' }}>
                            <CheckCircle size={14} />
                            {saveMessage}
                        </div>
                    )}

                    <PronunciationAssessment data={assessmentResult} sourceLangCode={sourceLangCode} langCode={langCode} onSpeak={onSpeakText} />

                    <div className="practice-actions">
                        <button
                            className={`record-button circle ${isRecording ? 'recording' : ''} ${isAnalyzing ? 'analyzing' : ''}`}
                            onClick={(e) => { e.stopPropagation(); if (practiceTooLong) return; isRecording ? stopRecording() : startRecording(); }}
                            disabled={isAnalyzing || practiceTooLong}
                            title={practiceTooLong ? t('card.ttsTooLong') : 'Practice pronunciation'}
                            style={practiceTooLong ? { opacity: 0.4, cursor: 'not-allowed' } : undefined}
                        >
                            {isAnalyzing ? <RotateCcw size={20} className="spin" /> : isRecording ? <MicOff size={20} /> : <Mic size={20} />}
                        </button>
                    </div>
                </div>
            </div>

            {/* AI 코치 피드백 영역 */}
            {(coachTip || coachLoading) && (
                <div className="coach-feedback-area">
                    <div className="coach-header">
                        <span className="coach-label">AI PRO COACH</span>
                    </div>
                    {coachTip
                        ? <p className="coach-tip-text">"{coachTip}"</p>
                        : <p className="coach-tip-text" style={{ opacity: 0.5 }}>…</p>}
                </div>
            )}
            </>)}

            {/* 카드 하단: 학습 팁 영역(+메모). 지문 슬롯이면 팁은 본문에 있으므로 메모만 노출 */}
            <div className="card-footer">
                {!bodySlot && <span className="tip-label">LEARNING TIP</span>}
                {!bodySlot && <div className="tip-content-wrapper">
                    {typeof learningTip === 'string' ? (
                        <p className={`tip-content font-${sourceLangCode}`}>
                            <AnnotatedText text={learningTip} annotations={annotations} />
                        </p>
                    ) : Array.isArray(learningTip) ? (
                        learningTip.map((tip, index) => {
                            const tipText = (tip && typeof tip === 'object') ? (tip.content || '') : String(tip || '');
                            return (
                                <p key={index} className={`tip-content font-${sourceLangCode}`}>
                                    • <AnnotatedText text={tipText} annotations={annotations} />
                                </p>
                            );
                        })
                    ) : (
                        <p className="tip-content">AI is analyzing the sentence...</p>
                    )}
                </div>}

                {/* AI Q&A 메모 */}
                {displayMemos.length > 0 && (
                    <div className="card-memos">
                        <span className="memo-section-label">🤖 AI Q&amp;A</span>
                        {displayMemos.map((memo, i) => (
                            <div key={memo.createdAt || i} className="memo-item memo-item-ai">
                                <p className="memo-query">💬 {memo.query}</p>
                                <p className="memo-response">{memo.response}</p>
                            </div>
                        ))}
                    </div>
                )}

                {/* 사용자 직접 메모 */}
                {displayNotes.length > 0 && (
                    <div className="card-memos">
                        <span className="memo-section-label memo-section-label-note">✏️ 내 메모</span>
                        {displayNotes.map((note, i) => (
                            <div key={note.createdAt || i} className="memo-item memo-item-note">
                                <p className="memo-note-text">{note.text}</p>
                            </div>
                        ))}
                    </div>
                )}
            </div>

            {/* 메모 팝업 — Portal로 body에 렌더링 (transform 부모 탈출) */}
            {showMemoPopup && createPortal(
                <div className="memo-popup-overlay" onClick={closePopup}>
                    <div className="memo-popup" onClick={e => e.stopPropagation()}>
                        {/* 헤더: 타이틀 + 닫기 */}
                        <div className="memo-popup-header">
                            <span className="memo-popup-title">메모</span>
                            <button className="memo-popup-close" onClick={closePopup} disabled={isMemoLoading}>✕</button>
                        </div>

                        {/* 탭 */}
                        <div className="memo-tab-bar">
                            <button
                                className={`memo-tab-btn ${memoTab === 'ai' ? 'active' : ''}`}
                                onClick={() => { setMemoTab('ai'); setLastResponse(null); setTimeout(() => memoInputRef.current?.focus(), 50); }}
                            >🤖 AI Q&amp;A</button>
                            <button
                                className={`memo-tab-btn memo-tab-note ${memoTab === 'note' ? 'active' : ''}`}
                                onClick={() => { setMemoTab('note'); setTimeout(() => noteInputRef.current?.focus(), 50); }}
                            >✏️ 내 메모</button>
                        </div>

                        {/* AI Q&A 탭 */}
                        {memoTab === 'ai' && (
                            <div className="memo-tab-content">
                                <div className="memo-input-row">
                                    <input
                                        ref={memoInputRef}
                                        type="text"
                                        className="memo-input"
                                        value={memoInput}
                                        onChange={e => setMemoInput(e.target.value)}
                                        onKeyDown={e => e.key === 'Enter' && handleMemoSubmit()}
                                        placeholder="예) run이 무슨 뜻이야?"
                                        disabled={isMemoLoading}
                                    />
                                    <button
                                        className="memo-submit-btn"
                                        onClick={handleMemoSubmit}
                                        disabled={!memoInput.trim() || isMemoLoading}
                                        title="전송"
                                    >
                                        {isMemoLoading ? <RotateCcw size={16} className="spin" /> : '→'}
                                    </button>
                                </div>
                                {isMemoLoading && (
                                    <div className="memo-loading-status">
                                        <span className="memo-loading-dot" />
                                        AI가 답변을 생성하고 있습니다...
                                    </div>
                                )}
                                {lastResponse && !isMemoLoading && (
                                    <div className="memo-popup-response">
                                        <p className="memo-popup-response-query">💬 {lastResponse.query}</p>
                                        <p className="memo-popup-response-text">{lastResponse.text}</p>
                                    </div>
                                )}
                            </div>
                        )}

                        {/* 내 메모 탭 */}
                        {memoTab === 'note' && (
                            <div className="memo-tab-content">
                                <div className="memo-input-row memo-note-row">
                                    <textarea
                                        ref={noteInputRef}
                                        className="memo-note-textarea"
                                        value={noteInput}
                                        onChange={e => setNoteInput(e.target.value)}
                                        onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleNoteSubmit(); } }}
                                        placeholder="기억하고 싶은 내용을 자유롭게 적어보세요. (Enter로 저장)"
                                        rows={3}
                                    />
                                    <button
                                        className="memo-submit-btn memo-note-submit-btn"
                                        onClick={handleNoteSubmit}
                                        disabled={!noteInput.trim()}
                                        title="저장"
                                    >+</button>
                                </div>
                                {displayNotes.length > 0 && (
                                    <div className="memo-note-list">
                                        {[...displayNotes].reverse().map((note, i) => (
                                            <div key={note.createdAt || i} className="memo-note-preview">
                                                <p>{note.text}</p>
                                                <span className="memo-note-date">{new Date(note.createdAt).toLocaleDateString()}</span>
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </div>
                        )}
                    </div>
                </div>,
                document.body
            )}
        </div>
    );
};

export default TranslationCard;
