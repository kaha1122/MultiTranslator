// 통역기 — 번역 탭 안의 "통역" 모드 (시범판).
//   두 사람이 휴대폰 한 대를 사이에 두고 차례로 말한다.
//   마이크를 누르고 말하면 글자가 입력창에 바로 보이고, [번역]을 한 번 누르면 듣기 끝내기 → 번역 → 상대 언어로 읽어 주기까지 이어진다.
//   받아쓰기는 두 길:
//     ① 웹(크롬 등): 브라우저 음성 인식(useLiveDictation) — 말하는 동안 글자가 따라 나온다.
//     ② 앱·그 밖: 녹음 뒤 서버 받아쓰기(/api/converse-stt, useFreeTalkRecorder) — 글자는 말이 끝난 뒤 한 번에 온다.
//        이때도 [번역] 한 번이면 녹음 끝내기 → 받아쓰기 → 번역 → 읽어 주기가 이어진다.
//   번역은 /api/translate, 소리는 App 의 읽어 주기를 그대로 쓴다(새 서버 길 없음).
//   발열 규칙: 마이크는 말하는 동안에만 열고, 이 화면을 떠나면 녹음을 버리고 아이폰 오디오 세션을 닫는다.
//             계속 도는 애니메이션은 쓰지 않는다.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { Mic, Square, Volume2, Keyboard, Trash2, Sparkles, Star, X } from 'lucide-react';
import TranslationCard from './TranslationCard';
import { useFreeTalkRecorder } from '../hooks/useFreeTalkRecorder';
import { useLiveDictation, liveDictationSupported } from '../hooks/useLiveDictation';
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
const LIVE_FLUSH_MS = 1500;        // [번역]을 누른 뒤 브라우저 음성 인식이 마지막 글자를 넘겨주기를 기다리는 한도
const NO_TIPS = [];                // 통역 문장에는 학습 팁이 없다(늘 같은 배열을 넘겨 "분석 중" 문구가 뜨지 않게)
export const INTERPRET_COST = 3;   // 번역 탭의 번역 한 번과 같은 값(무료 회원만 차감)

const isLang = (code) => ALL_LANGUAGES.some((l) => l.code === code);
const joinText = (a, b) => [String(a || '').trim(), String(b || '').trim()].filter(Boolean).join(' ').slice(0, MAX_DRAFT_CHARS);

function loadLangs(sourceLang, defaultPartnerLang) {
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(LANGS_KEY) || 'null'); } catch { /* noop */ }
    const me = isLang(saved?.me) ? saved.me : (isLang(sourceLang) ? sourceLang : 'ko');
    let partner = isLang(saved?.partner) ? saved.partner : defaultPartnerLang;
    if (!isLang(partner) || partner === me) partner = me === 'en' ? 'ko' : 'en';
    return { me, partner };
}

export default function InterpreterPanel(props) {
    const { active, t } = props;
    // 녹음·음성 인식이 끝난 뒤(시작 때 만들어진 옛 함수 안에서) 불리는 길이 있어, 바뀌는 값은 ref 로 읽는다.
    const propsRef = useRef(props);
    propsRef.current = props;

    const [langs, setLangs] = useState(() => loadLangs(props.sourceLang, props.defaultPartnerLang));
    const [turns, setTurns] = useState([]);
    const [draft, setDraft] = useState(null);       // { side: 'me' | 'partner', text }
    const [isTranslating, setIsTranslating] = useState(false);
    const [notice, setNotice] = useState('');
    const [liveSide, setLiveSide] = useState(null); // 브라우저 음성 인식으로 듣는 중인 쪽
    const [liveDenied, setLiveDenied] = useState(false);
    const [waitingTranslate, setWaitingTranslate] = useState(false); // [번역]을 눌렀고 마지막 글자를 기다리는 중
    // 학습 연결: 내가 한 말의 번역문을 바로 따라 말해 보는 카드(한 번에 하나). 열려 있는 동안 통역 마이크는 쉰다.
    const [practiceId, setPracticeId] = useState(null);
    const practiceIdRef = useRef(null); practiceIdRef.current = practiceId;
    const [savingId, setSavingId] = useState(null);

    const listEndRef = useRef(null);
    const stopTimerRef = useRef(null);
    const flushTimerRef = useRef(null);
    const langsRef = useRef(langs); langsRef.current = langs;
    const turnsRef = useRef(turns); turnsRef.current = turns;
    const draftRef = useRef(draft); draftRef.current = draft;
    const translatingRef = useRef(false);
    // 지금 이 화면이 보이는지 — 녹음을 시작하는 도중(권한·로그인을 기다리는 사이)에 화면을 떠난 경우를 잡는다.
    const activeRef = useRef(active); activeRef.current = active;
    // 녹음 시작 절차가 도는 중인지 — 두 마이크를 연달아 눌러 녹음기 둘이 함께 열리는 것을 막는다.
    const startingRef = useRef(false);
    const stopGuardUntilRef = useRef(0);
    const baseTextRef = useRef('');            // 이번 듣기를 시작하기 전에 입력창에 있던 글(뒤에 이어 붙인다)
    const pendingTranslateRef = useRef(false); // 듣기가 끝나는 대로 번역까지 이어 간다
    const liveOffRef = useRef(false);          // 이 기기에서 브라우저 음성 인식이 안 되는 것으로 드러남 → 녹음 길로
    const liveSideRef = useRef(null);

    const sameLang = langs.me === langs.partner;
    const langOf = (side) => (side === 'me' ? langs.me : langs.partner);
    const sideLang = (side) => (side === 'me' ? langsRef.current.me : langsRef.current.partner);

    const setPending = (v) => { pendingTranslateRef.current = v; setWaitingTranslate(v); };
    const clearFlushTimer = () => { if (flushTimerRef.current) { clearTimeout(flushTimerRef.current); flushTimerRef.current = null; } };
    const clearStopTimer = () => { if (stopTimerRef.current) { clearTimeout(stopTimerRef.current); stopTimerRef.current = null; } };

    // 아이폰: 통역 화면은 탁자에 켜 둔 채 오래 쉬는 일이 많다. 녹음이 끝날 때마다 '조금 뒤 세션 닫기'를 걸어 둔다.
    //   다시 녹음하면 네이티브 쪽에서 예약이 취소된다. 옛 앱에 이 기능이 없으면 조용히 넘어간다.
    const scheduleIdleEnd = useCallback((extraMs = 0) => {
        if (Capacitor.getPlatform() === 'ios') {
            BluetoothAudio.scheduleEndAudioSession?.({ delayMs: IDLE_END_MS + extraMs }).catch(() => {});
        }
    }, []);

    const recsRef = useRef({ recMe: null, recPartner: null });
    const micBusyNow = () => !!(recsRef.current.recMe?.isRecording || recsRef.current.recPartner?.isRecording
        || startingRef.current || liveSideRef.current);

    // 읽어 주기 — 아이폰은 읽는 시간만큼 여유를 두고 세션 닫기를 다시 건다(다시 듣기도 같은 길).
    const speak = useCallback((text, langCode) => {
        if (micBusyNow()) return; // 듣는 중·녹음을 여는 중에는 소리를 내지 않는다(소리가 섞이고, 세션 닫기 예약이 녹음을 무음으로 만들 수 있다)
        propsRef.current.onSpeak?.(text, langCode, undefined, { source: 'interpreter' });
        // 따라 말하기 카드가 열려 있으면 예약을 걸지 않는다 — 예약은 세션을 바로 재생 전용으로 바꿔 카드의 녹음을 무음으로 만들 수 있고,
        //   카드의 녹음기는 끝날 때마다 스스로 닫기 예약을 건다.
        if (!practiceIdRef.current) scheduleIdleEnd(String(text || '').length * SPEAK_MS_PER_CHAR);
    }, [scheduleIdleEnd]);

    // 입력창의 글을 번역하고 읽어 준다. 옛 함수 안에서도 불리므로 상태는 모두 ref 로 읽는다.
    const doTranslate = useCallback(async () => {
        const d = draftRef.current;
        const text = d?.text?.trim();
        const p = propsRef.current;
        const fromLang = d ? sideLang(d.side) : null;
        const toLang = d ? sideLang(d.side === 'me' ? 'partner' : 'me') : null;
        if (!text || translatingRef.current || startingRef.current || fromLang === toLang) return;
        if (recsRef.current.recMe?.isRecording || recsRef.current.recPartner?.isRecording || liveSideRef.current) return;
        if (!p.canSpendPoints(INTERPRET_COST, 'translationGen')) return; // 무료 회원 잔액 부족 → 충전 안내
        translatingRef.current = true;
        setIsTranslating(true);
        setNotice('');
        try {
            await p.ensureAnonymousUser?.();
            const prompt = buildInterpretPrompt({ text, fromLang, toLang, history: turnsRef.current });
            const SERVER_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';
            const headers = { 'Content-Type': 'application/json', ...(await getAuthHeaders()) };
            const res = await fetchWithTimeout(`${SERVER_URL}/api/translate`, {
                method: 'POST',
                headers,
                body: JSON.stringify({ prompt, byokGeminiKey: p.byokGeminiKey }),
                timeoutMs: 30000,
            });
            if (!res.ok) throw new Error(`translate ${res.status}`);
            const data = await res.json();
            const translated = parseInterpretReply(data?.text);
            if (!translated) throw new Error(`unreadable reply: ${String(data?.text || '').slice(0, 120)}`);
            setTurns((prev) => [...prev, { id: `${Date.now()}-${prev.length}`, side: d.side, fromLang, toLang, original: text, translated }]);
            setDraft(null);
            p.addAdPoints(INTERPRET_COST); // 무료 회원만 차감(Pro·Premium 은 addAdPoints 안에서 통과)
            if (!activeRef.current) return;  // 번역을 기다리는 사이 화면을 떠났으면 소리를 내지 않는다
            speak(translated, toLang);
        } catch (e) {
            console.error('[Interpreter] translate failed:', e?.message || e);
            setNotice(propsRef.current.t('interpreter.translateFailed'));
        } finally {
            translatingRef.current = false;
            setIsTranslating(false);
        }
    }, [speak]);

    // ── ① 브라우저 음성 인식(말하는 동안 글자가 보인다) ──
    const live = useLiveDictation({
        onText: (text) => {
            const side = liveSideRef.current;
            if (!side) return;
            const next = { side, text: joinText(baseTextRef.current, text) };
            draftRef.current = next;
            setDraft(next);
        },
        onEnd: ({ error }) => {
            liveSideRef.current = null;
            setLiveSide(null);
            clearFlushTimer();
            const wantTranslate = pendingTranslateRef.current;
            setPending(false);
            if (error === 'not-allowed' || error === 'service-not-allowed') { setLiveDenied(true); return; }
            if (error === 'language-not-supported') liveOffRef.current = true; // 다음부터는 녹음 길로
            if (!draftRef.current?.text?.trim()) {
                if (activeRef.current) setNotice(propsRef.current.t('interpreter.sttFailed'));
                return;
            }
            if (wantTranslate && activeRef.current) doTranslate();
        },
    });

    // ── ② 녹음 뒤 서버 받아쓰기 ──
    const onHeard = useCallback((side, text) => {
        const said = String(text || '').trim();
        const wantTranslate = pendingTranslateRef.current;
        setPending(false);
        if (!said) { setNotice(propsRef.current.t('interpreter.sttFailed')); return; }
        setNotice('');
        const next = { side, text: joinText(baseTextRef.current, said) };
        draftRef.current = next;
        setDraft(next);
        if (wantTranslate && activeRef.current) doTranslate();
    }, [doTranslate]);
    const onHeardMe = useCallback((text) => onHeard('me', text), [onHeard]);
    const onHeardPartner = useCallback((text) => onHeard('partner', text), [onHeard]);
    const recMe = useFreeTalkRecorder({ langCode: langs.me, onTranscript: onHeardMe });
    const recPartner = useFreeTalkRecorder({ langCode: langs.partner, onTranscript: onHeardPartner });
    recsRef.current = { recMe, recPartner };
    const recOf = (side) => (side === 'me' ? recMe : recPartner);

    const anyRecording = recMe.isRecording || recPartner.isRecording;
    const anyProcessing = recMe.isProcessing || recPartner.isProcessing;
    const micDenied = recMe.micDenied || recPartner.micDenied || liveDenied;
    const listening = anyRecording || !!liveSide;   // 어느 길로든 듣는 중
    const busy = listening || anyProcessing || isTranslating || waitingTranslate;

    const liveAbortRef = useRef(live.abort); liveAbortRef.current = live.abort;
    const releaseMic = useCallback(() => {
        clearStopTimer();
        clearFlushTimer();
        pendingTranslateRef.current = false;
        setWaitingTranslate(false);
        // 읽어 주던 소리를 먼저 멈춘다 — 재생 중에 세션을 닫으면 끊김·오류가 날 수 있다(FreeTalkingChat 과 같은 순서).
        try { propsRef.current.onStopSpeak?.(); } catch { /* noop */ }
        liveAbortRef.current?.();
        liveSideRef.current = null;
        setLiveSide(null);
        recsRef.current.recMe?.abortRecording?.();
        recsRef.current.recPartner?.abortRecording?.();
        // 아이폰: 오디오 세션을 완전히 닫는다(안 닫으면 발열 뒤 마이크가 먹통이 된다 — FreeTalkingChat 과 같은 처리).
        if (Capacitor.getPlatform() === 'ios') {
            BluetoothAudio.endAudioSession?.().catch(() => {});
        }
    }, []);

    // 따라 말하기 카드를 닫는다. 카드의 녹음기는 화면에서 사라져도 스스로 멈추지 않으므로,
    //   앱이 뒤로 갈 때 쓰는 신호를 보내 녹음 중이면 먼저 멈추게 한 뒤 카드를 내린다.
    const closePractice = useCallback(() => {
        if (!practiceIdRef.current) return;
        try { window.dispatchEvent(new Event('app-background')); } catch { /* noop */ }
        setPracticeId(null);
    }, []);

    // 통역 화면을 벗어나면(탭 이동·번역 모드로 전환) 마이크를 놓는다.
    const wasActiveRef = useRef(false);
    useEffect(() => {
        if (!active && wasActiveRef.current) { closePractice(); releaseMic(); }
        wasActiveRef.current = active;
    }, [active, releaseMic, closePractice]);
    useEffect(() => () => { if (wasActiveRef.current) releaseMic(); }, [releaseMic]);

    // 앱이 뒤로 가면 브라우저 음성 인식도 버린다(녹음 쪽은 훅이 스스로 버린다).
    useEffect(() => {
        const onBg = () => {
            if (!liveSideRef.current) return;
            liveAbortRef.current?.();
            liveSideRef.current = null;
            setLiveSide(null);
            pendingTranslateRef.current = false;
            setWaitingTranslate(false);
        };
        const onVis = () => { if (document.hidden) onBg(); };
        window.addEventListener('app-background', onBg);
        document.addEventListener('visibilitychange', onVis);
        return () => {
            window.removeEventListener('app-background', onBg);
            document.removeEventListener('visibilitychange', onVis);
        };
    }, []);

    // 녹음이 끝나면(스스로 끝냈든 백그라운드로 버려졌든) 자동 종료 시계를 지운다.
    useEffect(() => { if (!anyRecording) clearStopTimer(); }, [anyRecording]);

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
    // 받아쓰기가 실패로 끝났는데(빈 글) 번역 대기가 남는 일이 없게 한다.
    useEffect(() => {
        if (!anyRecording && !anyProcessing && !liveSide && !isTranslating && pendingTranslateRef.current && !flushTimerRef.current) {
            const id = setTimeout(() => { if (pendingTranslateRef.current && !translatingRef.current) setPending(false); }, 2000);
            return () => clearTimeout(id);
        }
        return undefined;
    }, [anyRecording, anyProcessing, liveSide, isTranslating, waitingTranslate]);

    useEffect(() => {
        try { localStorage.setItem(LANGS_KEY, JSON.stringify(langs)); } catch { /* noop */ }
    }, [langs]);

    useEffect(() => {
        if (active && turns.length) listEndRef.current?.scrollIntoView?.({ block: 'nearest' });
    }, [turns.length, active]);

    const stopRecorder = (side) => {
        clearStopTimer();
        stopGuardUntilRef.current = Date.now() + STOP_GUARD_MS;
        recOf(side).stopRecording();
    };

    const handleMic = async (side) => {
        // 듣는 중인 쪽을 다시 누르면 듣기만 끝낸다(글자는 입력창에 남는다).
        if (liveSide) { if (liveSide === side) live.stop(); return; }
        if (recOf(side).isRecording) { stopRecorder(side); return; }
        if (Date.now() < stopGuardUntilRef.current) return;
        if (startingRef.current || busy || sameLang || practiceIdRef.current) return;

        setNotice('');
        setLiveDenied(false);
        // 같은 쪽이 이어서 말하면 뒤에 붙이고, 다른 쪽이면 새로 시작한다.
        const keep = draftRef.current && draftRef.current.side === side ? draftRef.current.text : '';
        baseTextRef.current = keep;
        const next = { side, text: keep };
        draftRef.current = next;
        setDraft(next);
        try { propsRef.current.onStopSpeak?.(); } catch { /* noop */ } // 읽어 주는 소리가 섞이지 않게

        if (liveDictationSupported() && !liveOffRef.current) {
            const locale = getLangInfo(langOf(side))?.tts || langOf(side);
            liveSideRef.current = side;
            if (live.start(locale)) { setLiveSide(side); return; }
            liveSideRef.current = null;
            liveOffRef.current = true; // 시작조차 못 하면 녹음 길로
        }

        const rec = recOf(side);
        startingRef.current = true;
        try {
            await propsRef.current.ensureAnonymousUser?.();
            if (!activeRef.current) return;             // 기다리는 사이 화면을 떠났다 — 마이크를 열지 않는다
            await rec.startRecording();
            // 여는 사이 화면을 떠났거나 [취소]·[지우기]를 눌렀다 — 방금 연 녹음·세션을 바로 닫는다
            if (!activeRef.current || !draftRef.current) { releaseMic(); return; }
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
        if (busy || sameLang) return;
        setNotice('');
        const next = { side, text: draftRef.current?.side === side ? draftRef.current.text : '' };
        draftRef.current = next;
        setDraft(next);
    };

    // [번역] 한 번으로: 듣는 중이면 듣기를 끝내고 → (받아쓰기) → 번역 → 읽어 주기.
    const handleTranslate = () => {
        if (isTranslating || waitingTranslate || sameLang) return;
        if (liveSide) {
            setPending(true);
            live.stop();
            // 브라우저가 끝났다는 신호를 안 주는 경우를 대비해, 조금 기다린 뒤 지금 글로 번역한다.
            clearFlushTimer();
            flushTimerRef.current = setTimeout(() => {
                flushTimerRef.current = null;
                if (!pendingTranslateRef.current) return;
                setPending(false);
                liveAbortRef.current?.();
                liveSideRef.current = null;
                setLiveSide(null);
                if (activeRef.current) doTranslate();
            }, LIVE_FLUSH_MS);
            return;
        }
        if (anyRecording) {
            const side = recMe.isRecording ? 'me' : 'partner';
            setPending(true);
            stopRecorder(side); // 받아쓴 글이 오면 onHeard 가 번역까지 이어 간다
            return;
        }
        if (anyProcessing) { setPending(true); return; }
        doTranslate();
    };

    // ── 학습 연결: 보관함 저장 · 따라 말하기 ──
    const patchTurn = (id, patch) => setTurns((prev) => prev.map((x) => (x.id === id ? { ...x, ...patch } : x)));

    // 내가 한 말의 번역문(상대 언어 문장)을 보관함에 저장한다. 원문도 함께 남는다.
    const saveTurn = async (turn) => {
        if (turn.savedId || savingId) return;
        setSavingId(turn.id);
        try {
            const r = await propsRef.current.saveCard?.({
                original: turn.original, translated: turn.translated,
                fromLang: turn.fromLang, toLang: turn.toLang, pronunciationScore: turn.score ?? null,
            });
            if (r?.id) {
                patchTurn(turn.id, { savedId: r.id });
                if (r.status === 'duplicate' && turn.score != null) propsRef.current.updateCardScore?.(r.id, turn.score);
                setNotice(propsRef.current.t(r.status === 'duplicate' ? 'interpreter.alreadySaved' : 'interpreter.saved'));
            } else if (r?.status === 'error') {
                setNotice(propsRef.current.t('interpreter.saveFailed'));
            }
        } finally {
            setSavingId(null);
        }
    };

    // 따라 말한 점수를 말풍선에 남기고, 이미 저장한 문장이면 보관함 카드의 점수도 고친다.
    const onPracticeResult = (turnId, result) => {
        const score = result?.pronunciationScore;
        if (score == null) return;
        const turn = turnsRef.current.find((x) => x.id === turnId);
        if (!turn || turn.score === score) return;
        patchTurn(turnId, { score });
        if (turn.savedId) propsRef.current.updateCardScore?.(turn.savedId, score);
    };

    const openPractice = (turn) => {
        if (busy || startingRef.current) return;
        try { propsRef.current.onStopSpeak?.(); } catch { /* noop */ }
        setNotice('');
        setPracticeId(turn.id);
    };

    const setLang = (side, code) => setLangs((prev) => ({ ...prev, [side]: code }));

    const langSelect = (side) => (
        <label className="itp-lang">
            <span className="itp-lang-label">{t(side === 'me' ? 'interpreter.myLang' : 'interpreter.partnerLang')}</span>
            <select value={langOf(side)} onChange={(e) => setLang(side, e.target.value)} disabled={busy}>
                {ALL_LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code}>{l.flag} {l.name}</option>
                ))}
            </select>
        </label>
    );

    const micButton = (side) => {
        const rec = recOf(side);
        const info = getLangInfo(langOf(side));
        const on = rec.isRecording || liveSide === side;
        return (
            <div className={`itp-mic-col itp-${side}`}>
                <button
                    type="button"
                    className={`itp-mic ${on ? 'is-recording' : ''}`}
                    onClick={() => handleMic(side)}
                    disabled={(!on && busy) || sameLang || !!practiceId}
                    aria-label={`${info?.name || ''} — ${t(on ? 'interpreter.tapToStop' : 'interpreter.tapToSpeak')}`}
                >
                    {on ? <Square size={26} /> : <Mic size={28} />}
                </button>
                <div className="itp-mic-lang">{info?.flag} {info?.name}</div>
                <div className="itp-mic-hint">
                    {on ? t('interpreter.listening')
                        : rec.isProcessing ? t('interpreter.recognizing')
                            : t('interpreter.tapToSpeak')}
                </div>
                <button type="button" className="itp-type-btn" onClick={() => handleType(side)} disabled={busy || sameLang}>
                    <Keyboard size={14} /> {t('interpreter.typeInstead')}
                </button>
            </div>
        );
    };

    const draftInfo = draft ? getLangInfo(langOf(draft.side)) : null;
    const hasText = !!draft?.text?.trim();
    // 녹음 길에서는 말하는 동안 글자가 없으므로, 듣는 중·받아 적는 중에도 [번역]을 누를 수 있게 한다.
    const canTranslate = !!draft && !isTranslating && !waitingTranslate && !sameLang
        && (hasText || anyRecording || anyProcessing);
    const draftStatus = isTranslating ? t('interpreter.translating')
        : (anyProcessing || waitingTranslate) ? t('interpreter.recognizing')
            : listening ? t('interpreter.listening') : '';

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
                                disabled={listening}
                                aria-label={t('interpreter.replay')}
                                title={t('interpreter.replay')}
                            >
                                <Volume2 size={16} />
                            </button>
                            {turn.side === 'me' && (
                                <div className="itp-learn">
                                    <button type="button" className="itp-learn-btn" onClick={() => openPractice(turn)} disabled={busy || practiceId === turn.id}>
                                        <Mic size={14} /> {t('interpreter.practice')}
                                        {turn.score != null && <strong className="itp-score">{Math.round(turn.score)}</strong>}
                                    </button>
                                    <button
                                        type="button"
                                        className={`itp-learn-btn ${turn.savedId ? 'is-saved' : ''}`}
                                        onClick={() => saveTurn(turn)}
                                        disabled={!!turn.savedId || savingId === turn.id}
                                    >
                                        <Star size={14} fill={turn.savedId ? 'currentColor' : 'none'} />
                                        {t(turn.savedId ? 'interpreter.savedShort' : 'interpreter.save')}
                                    </button>
                                </div>
                            )}
                        </div>
                        {practiceId === turn.id && (() => {
                            const info = getLangInfo(turn.toLang);
                            return (
                                <div className="itp-practice library-card-wrapper">
                                    <button type="button" className="itp-practice-close" onClick={closePractice} aria-label={t('interpreter.closePractice')}>
                                        <X size={16} /> {t('interpreter.closePractice')}
                                    </button>
                                    <TranslationCard
                                        language={info?.name}
                                        langCode={turn.toLang}
                                        sourceLangCode={props.sourceLang}
                                        text={turn.translated}
                                        sourceTranslation={turn.original}
                                        learningTip={NO_TIPS}
                                        badgeColor={info?.color}
                                        badgeTextColor={info?.textColor}
                                        onSpeak={() => speak(turn.translated, turn.toLang)}
                                        onSpeakText={(text, lc) => speak(text, lc)}
                                        onSave={() => saveTurn(turn)}
                                        isSaved={!!turn.savedId}
                                        savedCardId={turn.savedId}
                                        onPracticeResult={(lc, result) => onPracticeResult(turn.id, result)}
                                        onTrialLimitReached={props.onTrialLimitReached}
                                        onPronSuccess={props.onPronSuccess}
                                        onBookmarkPrompt={props.onBookmarkPrompt}
                                        onTargetAchieved={props.onTargetAchieved}
                                        targetGoal={props.languageGoals?.[turn.toLang] || 60}
                                    />
                                </div>
                            );
                        })()}
                    </div>
                ))}
                <div ref={listEndRef} />
            </div>

            {draft && (
                <div className={`itp-draft itp-${draft.side}`}>
                    <div className="itp-draft-label">
                        <span>{draftInfo?.flag} {draftInfo?.name}</span>
                        {draftStatus && <span className="itp-draft-status">{draftStatus}</span>}
                    </div>
                    <textarea
                        rows={2}
                        value={draft.text}
                        maxLength={MAX_DRAFT_CHARS}
                        onChange={(e) => { const next = { ...draft, text: e.target.value }; draftRef.current = next; setDraft(next); }}
                        placeholder={listening ? t('interpreter.speakNow') : t('interpreter.draftPlaceholder')}
                        readOnly={listening || anyProcessing || isTranslating || waitingTranslate}
                    />
                    <div className="itp-draft-actions">
                        <button
                            type="button"
                            className="itp-cancel"
                            onClick={() => { releaseMic(); draftRef.current = null; setDraft(null); }}
                            disabled={isTranslating}
                        >
                            {t('interpreter.cancel')}
                        </button>
                        <button type="button" className="translate-btn itp-translate" onClick={handleTranslate} disabled={!canTranslate}>
                            <Sparkles size={20} />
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
                <button
                    type="button"
                    className="itp-clear"
                    onClick={() => { closePractice(); releaseMic(); setTurns([]); draftRef.current = null; setDraft(null); setNotice(''); }}
                >
                    <Trash2 size={14} /> {t('interpreter.clear')}
                </button>
            )}
        </div>
    );
}
