// 말하는 동안 글자가 바로 보이는 받아쓰기 — 브라우저에 들어 있는 음성 인식(Web Speech API)을 쓴다.
//   통역 화면 전용. 웹(크롬·사파리 등)에서만 쓴다: 앱(Capacitor) 안의 웹뷰에는 이 기능이 없거나 믿을 수 없어
//   거기서는 녹음 뒤 서버 받아쓰기(useFreeTalkRecorder)로 간다.
//   한 번 시작하면 말이 멎을 때 스스로 끝난다(continuous=false). 안드로이드 크롬은 이어 듣기(continuous)에서
//   같은 글자가 겹쳐 나오는 문제가 있어 쓰지 않는다. 더 말하려면 마이크를 다시 누르면 뒤에 이어 붙는다(호출한 쪽 처리).
import { useCallback, useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';

const getSR = () => (typeof window === 'undefined' ? null : (window.SpeechRecognition || window.webkitSpeechRecognition || null));

export function liveDictationSupported() {
    if (Capacitor.isNativePlatform()) return false;
    return !!getSR();
}

/**
 * @param {object} p
 * @param {(text: string) => void} p.onText  지금까지 들은 글(확정 + 아직 바뀔 수 있는 부분)
 * @param {(r: { error: string|null, text: string }) => void} p.onEnd  듣기가 끝났을 때(버린 경우엔 부르지 않는다)
 */
export function useLiveDictation({ onText, onEnd }) {
    const [isListening, setIsListening] = useState(false);
    const recRef = useRef(null);
    const cbRef = useRef({ onText, onEnd });
    useEffect(() => { cbRef.current = { onText, onEnd }; });

    const abort = useCallback(() => {
        const rec = recRef.current;
        if (!rec) return;
        rec.__aborted = true;
        recRef.current = null;
        setIsListening(false);
        try { rec.abort(); } catch { /* noop */ }
    }, []);

    // locale: 'ko-KR' 같은 값. 시작했으면 true.
    const start = useCallback((locale) => {
        const SR = getSR();
        if (!SR) return false;
        abort();
        let rec;
        try { rec = new SR(); } catch { return false; }
        rec.lang = locale;
        rec.interimResults = true;
        rec.continuous = false;
        rec.maxAlternatives = 1;
        let finalText = '';
        let lastText = '';
        let error = null;
        rec.onresult = (e) => {
            let interim = '';
            for (let i = e.resultIndex; i < e.results.length; i++) {
                const r = e.results[i];
                if (r.isFinal) finalText += r[0].transcript;
                else interim += r[0].transcript;
            }
            lastText = `${finalText}${interim}`.trim();
            if (!rec.__aborted) cbRef.current.onText?.(lastText);
        };
        rec.onerror = (e) => { error = e?.error || 'error'; };
        rec.onend = () => {
            if (recRef.current === rec) { recRef.current = null; setIsListening(false); }
            if (!rec.__aborted) cbRef.current.onEnd?.({ error, text: lastText });
        };
        try { rec.start(); } catch { return false; }
        recRef.current = rec;
        setIsListening(true);
        return true;
    }, [abort]);

    // 듣기를 끝낸다 — 지금까지 들은 글은 onText·onEnd 로 마저 온다.
    const stop = useCallback(() => {
        try { recRef.current?.stop(); } catch { /* noop */ }
    }, []);

    useEffect(() => abort, [abort]);

    return { isListening, start, stop, abort };
}
