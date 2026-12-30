// 통역기 — 번역 탭 안의 "통역" 모드 (시범판).
//   두 사람이 휴대폰 한 대를 사이에 두고 차례로 말한다.
//   마이크 누르고 말하기 → 다시 눌러 끝내기 → 받아쓴 글 확인(고칠 수 있음) → [번역] → 상대 언어 글 + 소리.
//   새 서버 길은 없다: 받아쓰기는 프리토킹의 /api/converse-stt, 번역은 /api/translate, 소리는 App 의 읽어 주기를 그대로 쓴다.
//   발열 규칙: 마이크는 말하는 동안에만 열고, 이 화면을 떠나면 녹음을 버리고 아이폰 오디오 세션을 닫는다.
//             계속 도는 애니메이션은 쓰지 않는다.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Mic, Square, Volume2, Keyboard, Trash2, Sparkles } from 'lucide-react';
import { useFreeTalkRecorder } from '../hooks/useFreeTalkRecorder';
import { fetchWithTimeout, getAuthHeaders } from '../utils/authFetch';
import { ALL_LANGUAGES, getLangInfo } from '../config/languages';
import { buildInterpretPrompt, parseInterpretReply } from '../utils/interpretPrompt';
import './InterpreterPanel.css';

const BluetoothAudio = registerPlugin('BluetoothAudio');

const LANGS_KEY = 'interpreterLangs';
const MAX_RECORD_MS = 55000;       // 서버 받아쓰기 한도(60초)보다 조금 짧게 스스로 끝낸다
const MAX_DRAFT_CHARS = 600;
const IDLE_END_MS = 60000;         // 아이폰: 말이 끝나고 이만큼 쉬면 오디오 세션을 완전히 닫는다(다시 녹음하면 자동 취소)
const SPEAK_MS_PER_CHAR = 200;     // 읽어 주는 데 걸릴 시간 어림(글자당) — 읽는 도중에 세션이 닫히지 않게 그만큼 더 기다린다
const STOP_GUARD_MS = 800;         // 끝내기를 누른 직후 잠깐은 새 녹음을 받지 않는다(앞 녹음의 정리와 겹치지 않게)
export const INTERPRET_COST = 3;   // 번역 탭의 번역 한 번과 같은 값(무료 회원만 차감)

const isLang = (code) => ALL_LANGUAGES.some((l) => l.code === code);

function loadLangs(sourceLang, defaultPartnerLang) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(LANGS_KEY) || 'null'); } catch { /* noop */ }
    const me = isLang(saved?.me) ? saved.me : (isLang(sourceLang) ? sourceLang : 'ko');
    let partner = isLang(saved?.partner) ? saved.partner : defaultPartnerLang;
    if (!isLang(partner) || partner === me) partner = me === 'en' ? 'ko' : 'en';
    return { me, partner };
}

export default function InterpreterPanel({
    active, t, sourceLang, defaultPartnerLang,
    byokGeminiKey, ensureAnonymousUser,
    canSpendPoints, addAdPoints, onSpeak, onStopSpeak,
}) {
    const [langs, setLangs] = useState(() => loadLangs(sourceLang, defaultPartnerLang));
    const [turns, setTurns] = useState([]);
    const [draft, setDraft] = useState(null);       // { side: 'me' | 'partner', text }
    const [isTranslating, setIsTranslating] = useState(false);
    const [notice, setNotice] = useState('');
    const listEndRef = useRef(null);
    const stopTimerRef = useRef(null);
    const turnsRef = useRef(turns);
    turnsRef.current = turns;
    // 지금 이 화면이 보이는지 — 녹음을 시작하는 도중(권한·로그인을 기다리는 사이)에 화면을 떠난 경우를 잡는다.
    const activeRef = useRef(active);
    activeRef.current = active;
    // 녹음 시작 절차가 도는 중인지 — 두 마이크를 연달아 눌러 녹음기 둘이 함께 열리는 것을 막는다.
    const startingRef = useRef(false);
    const onStopSpeakRef = useRef(onStopSpeak);
    onStopSpeakRef.current = onStopSpeak;

    const sameLang = langs.me === langs.partner;
    const langOf = (side) => (side === 'me' ? langs.me : langs.partner);

    const onHeard = useCallback((side, text) => {
        const said = String(text || '').trim();
        if (!said) { setNotice(t('interpreter.sttFailed')); return; }
        setNotice('');
        setDraft({ side, text: said.slice(0, MAX_DRAFT_CHARS) });
    }, [t]);

    const onHeardMe = useCallback((text) => onHeard('me', text), [onHeard]);
    const onHeardPartner = useCallback((text) => onHeard('partner', text), [onHeard]);
    const recMe = useFreeTalkRecorder({ langCode: langs.me, onTranscript: onHeardMe });
    const recPartner = useFreeTalkRecorder({ langCode: langs.partner, onTranscript: onHeardPartner });
    const recOf = (side) => (side === 'me' ? recMe : recPartner);

    const anyRecording = recMe.isRecording || recPartner.isRecording;
    const anyProcessing = recMe.isProcessing || recPartner.isProcessing;
    const micDenied = recMe.micDenied || recPartner.micDenied;

    const clearStopTimer = () => {
        if (stopTimerRef.current) { clearTimeout(stopTimerRef.current); stopTimerRef.current = null; }
    };

    // 최신 녹음기를 ref 로 잡아 둔다 — 화면을 떠날 때 쓰는 정리 함수가 옛 값을 붙들지 않게.
    const recsRef = useRef({ recMe, recPartner });
    recsRef.current = { recMe, recPartner };

    const releaseMic = useCallback(() => {
        clearStopTimer();
        // 읽어 주던 소리를 먼저 멈춘다 — 재생 중에 세션을 닫으면 끊김·오류가 날 수 있다(FreeTalkingChat 과 같은 순서).
        try { onStopSpeakRef.current?.(); } catch { /* noop */ }
        recsRef.current.recMe.abortRecording?.();
        recsRef.current.recPartner.abortRecording?.();
        // 아이폰: 오디오 세션을 완전히 닫는다(안 닫으면 발열 뒤 마이크가 먹통이 된다 — FreeTalkingChat 과 같은 처리).
        if (Capacitor.getPlatform() === 'ios') {
            BluetoothAudio.endAudioSession?.().catch(() => {});
        }
    }, []);

    // 통역 화면을 벗어나면(탭 이동·번역 모드로 전환) 마이크를 놓는다.
    const wasActiveRef = useRef(false);
    useEffect(() => {
        if (!active && wasActiveRef.current) releaseMic();
        wasActiveRef.current = active;
    }, [active, releaseMic]);
    useEffect(() => () => { if (wasActiveRef.current) releaseMic(); }, [releaseMic]);

    // 녹음이 끝나면(스스로 끝냈든 백그라운드로 버려졌든) 자동 종료 시계를 지운다.
    useEffect(() => { if (!anyRecording) clearStopTimer(); }, [anyRecording]);

    // 아이폰: 통역 화면은 탁자에 켜 둔 채 오래 쉬는 일이 많다. 녹음이 끝날 때마다 '조금 뒤 세션 닫기'를 걸어 둔다.
    //   다시 녹음하면 네이티브 쪽에서 예약이 취소된다. 옛 앱에 이 기능이 없으면 조용히 넘어간다.
    const scheduleIdleEnd = useCallback((extraMs = 0) => {
        if (Capacitor.getPlatform() === 'ios') {
            BluetoothAudio.scheduleEndAudioSession?.({ delayMs: IDLE_END_MS + extraMs }).catch(() => {});
        }
    }, []);
    const wasRecordingRef = useRef(false);
    useEffect(() => {
        if (wasRecordingRef.current && !anyRecording && activeRef.current) scheduleIdleEnd();
        wasRecordingRef.current = anyRecording;
    }, [anyRecording, scheduleIdleEnd]);
    // 녹음을 열다가 실패한 경우(마이크를 못 잡음 등)에도 세션은 이미 켜졌을 수 있다 — 닫기를 걸어 둔다.
    const startError = recMe.lastError || recPartner.lastError;
    useEffect(() => {
        if (startError && !anyRecording && !startingRef.current && activeRef.current) scheduleIdleEnd();
    }, [startError, anyRecording, scheduleIdleEnd]);
    const stopGuardUntilRef = useRef(0);

    useEffect(() => {
        try { localStorage.setItem(LANGS_KEY, JSON.stringify(langs)); } catch { /* noop */ }
    }, [langs]);

    useEffect(() => {
        if (active && turns.length) listEndRef.current?.scrollIntoView?.({ block: 'nearest' });
    }, [turns.length, active]);

    const handleMic = async (side) => {
        const rec = recOf(side);
        if (rec.isRecording) { clearStopTimer(); stopGuardUntilRef.current = Date.now() + STOP_GUARD_MS; rec.stopRecording(); return; }
        if (Date.now() < stopGuardUntilRef.current) return;
        if (startingRef.current || anyRecording || anyProcessing || isTranslating || sameLang) return;
        startingRef.current = true;
        try {
            setNotice('');
            setDraft(null);
            try { onStopSpeak?.(); } catch { /* noop */ } // 읽어 주는 소리가 녹음에 섞이지 않게
            await ensureAnonymousUser?.();
            if (!activeRef.current) return;             // 기다리는 사이 화면을 떠났다 — 마이크를 열지 않는다
            await rec.startRecording();
            if (!activeRef.current) { releaseMic(); return; } // 여는 사이 떠났다 — 방금 연 녹음·세션을 바로 닫는다
        } finally {
            startingRef.current = false;
        }
        clearStopTimer();
        stopTimerRef.current = setTimeout(() => {
            stopTimerRef.current = null;
            const r = side === 'me' ? recsRef.current.recMe : recsRef.current.recPartner;
            if (r.isRecording) { stopGuardUntilRef.current = Date.now() + STOP_GUARD_MS; r.stopRecording(); }
        }, MAX_RECORD_MS);
    };

    const handleType = (side) => {
        if (anyRecording || anyProcessing || isTranslating || sameLang) return;
        setNotice('');
        setDraft({ side, text: '' });
    };

    // 읽어 주기 — 아이폰은 읽는 시간만큼 여유를 두고 세션 닫기를 다시 건다(다시 듣기도 같은 길).
    const speak = (text, langCode) => {
        if (anyRecording || startingRef.current) return; // 녹음 중·녹음을 여는 중에는 소리를 내지 않는다(세션 닫기 예약이 녹음을 무음으로 만들 수 있다)
        onSpeak?.(text, langCode, undefined, { source: 'interpreter' });
        scheduleIdleEnd(String(text || '').length * SPEAK_MS_PER_CHAR);
    };

    const handleTranslate = async () => {
        const text = draft?.text?.trim();
        if (!text || isTranslating || sameLang || anyRecording) return;
        if (!canSpendPoints(INTERPRET_COST, 'translationGen')) return; // 무료 회원 잔액 부족 → 충전 안내
        const side = draft.side;
        const fromLang = langOf(side);
        const toLang = langOf(side === 'me' ? 'partner' : 'me');
        setIsTranslating(true);
        setNotice('');
        try {
            await ensureAnonymousUser?.();
            const prompt = buildInterpretPrompt({ text, fromLang, toLang, history: turnsRef.current });
            const SERVER_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';
            const headers = { 'Content-Type': 'application/json', ...(await getAuthHeaders()) };
            const res = await fetchWithTimeout(`${SERVER_URL}/api/translate`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ prompt, byokGeminiKey }),
                timeoutMs: 30000,
            });
            if (!res.ok) throw new Error(`translate ${res.status}`);
            const data = await res.json();
            const translated = parseInterpretReply(data?.text);
            if (!translated) throw new Error('empty translation');
            setTurns((prev) => [...prev, { id: `${Date.now()}-${prev.length}`, side, fromLang, toLang, original: text, translated }]);
            setDraft(null);
            addAdPoints(INTERPRET_COST); // 무료 회원만 차감(Pro·Premium 은 addAdPoints 안에서 통과)
            if (!activeRef.current) return;             // 번역을 기다리는 사이 화면을 떠났으면 소리를 내지 않는다
            speak(translated, toLang);
        } catch (e) {
            console.error('[Interpreter] translate failed:', e?.message || e);
            setNotice(t('interpreter.translateFailed'));
        } finally {
            setIsTranslating(false);
        }
    };

    const setLang = (side, code) => setLangs((prev) => ({ ...prev, [side]: code }));

    const langSelect = (side) => (
        <label className="itp-lang">
            <span className="itp-lang-label">{t(side === 'me' ? 'interpreter.myLang' : 'interpreter.partnerLang')}</span>
            <select
                value={langOf(side)}
                onChange={(e) => setLang(side, e.target.value)}
                disabled={anyRecording || anyProcessing || isTranslating}
            >
                {ALL_LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code}>{l.flag} {l.name}</option>
                ))}
            </select>
        </label>
    );

    const micButton = (side) => {
        const rec = recOf(side);
        const info = getLangInfo(langOf(side));
        const otherBusy = !rec.isRecording && (anyRecording || anyProcessing || isTranslating);
        return (
            <div className={`itp-mic-col itp-${side}`}>
                <button
                    type="button"
                    className={`itp-mic ${rec.isRecording ? 'is-recording' : ''}`}
                    onClick={() => handleMic(side)}
                    disabled={otherBusy || sameLang}
                    aria-label={`${info?.name || ''} — ${t(rec.isRecording ? 'interpreter.tapToStop' : 'interpreter.tapToSpeak')}`}
                >
                    {rec.isRecording ? <Square size={26} /> : <Mic size={28} />}
                </button>
                <div className="itp-mic-lang">{info?.flag} {info?.name}</div>
                <div className="itp-mic-hint">
                    {rec.isRecording ? t('interpreter.tapToStop')
                        : rec.isProcessing ? t('interpreter.recognizing')
                            : t('interpreter.tapToSpeak')}
                </div>
                <button
                    type="button"
                    className="itp-type-btn"
                    onClick={() => handleType(side)}
                    disabled={anyRecording || anyProcessing || isTranslating || sameLang}
                >
                    <Keyboard size={14} /> {t('interpreter.typeInstead')}
                </button>
            </div>
        );
    };

    const draftInfo = draft ? getLangInfo(langOf(draft.side)) : null;

    return (
        <div className="itp-panel">
            <div className="itp-langs">
                {langSelect('partner')}
                <span className="itp-langs-arrow" aria-hidden="true">⇄</span>
                {langSelect('me')}
            </div>
            {sameLang && <div className="itp-notice">{t('interpreter.sameLang')}</div>}

            <div className="itp-list">
                {turns.length === 0 && !draft && (
                    <p className="itp-empty">{t('interpreter.emptyHint')}</p>
                )}
                {turns.map((turn) => (
                    <div key={turn.id} className={`itp-turn itp-${turn.side}`}>
                        <div className="itp-bubble">
                            <div className="itp-original">{turn.original}</div>
                            <div className="itp-translated">{turn.translated}</div>
                            <button
                                type="button"
                                className="itp-replay"
                                onClick={() => speak(turn.translated, turn.toLang)}
                                disabled={anyRecording}
                                aria-label={t('interpreter.replay')}
                                title={t('interpreter.replay')}
                            >
                                <Volume2 size={16} />
                            </button>
                        </div>
                    </div>
                ))}
                <div ref={listEndRef} />
            </div>

            {draft && (
                <div className={`itp-draft itp-${draft.side}`}>
                    <div className="itp-draft-label">{draftInfo?.flag} {draftInfo?.name}</div>
                    <textarea
                        rows={2}
                        value={draft.text}
                        maxLength={MAX_DRAFT_CHARS}
                        onChange={(e) => setDraft({ ...draft, text: e.target.value })}
                        placeholder={t('interpreter.draftPlaceholder')}
                        disabled={isTranslating}
                    />
                    <div className="itp-draft-actions">
                        <button type="button" className="itp-cancel" onClick={() => setDraft(null)} disabled={isTranslating}>
                            {t('interpreter.cancel')}
                        </button>
                        <button
                            type="button"
                            className="translate-btn"
                            onClick={handleTranslate}
                            disabled={isTranslating || !draft.text.trim() || sameLang || anyRecording}
                        >
                            <Sparkles size={18} />
                            {isTranslating ? t('interpreter.translating') : t('interpreter.translateBtn')}
                        </button>
                    </div>
                </div>
            )}

            {notice && <div className="itp-notice" role="alert">{notice}</div>}
            {micDenied && (
                <div className="itp-notice" role="alert">
                    {t('interpreter.micDenied')}
                    {Capacitor.isNativePlatform() && (
                        <button type="button" className="itp-link" onClick={recMe.openAppSettings}>
                            {t('interpreter.openSettings')}
                        </button>
                    )}
                </div>
            )}

            <div className="itp-mics">
                {micButton('partner')}
                {micButton('me')}
            </div>

            {turns.length > 0 && (
                <button type="button" className="itp-clear" onClick={() => { setTurns([]); setDraft(null); setNotice(''); }}>
                    <Trash2 size={14} /> {t('interpreter.clear')}
                </button>
            )}
        </div>
    );
}
