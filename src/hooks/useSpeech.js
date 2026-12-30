// 소리 내어 읽어 주기(TTS). (App.jsx 에서 옮김 — 2026-12-19)
//   App 안에 있던 코드를 글자 그대로 옮긴 것이라 동작은 같다. App 의 값은 인자로 받고, App 이 쓰는 것만 돌려준다.
import { useRef } from 'react';
import { Capacitor } from '@capacitor/core';
import { TextToSpeech } from '@capacitor-community/text-to-speech';
import { authFetch } from '../utils/authFetch';
import { getCachedAudio, putCachedAudio, deleteCachedAudio } from '../utils/ttsAudioCache';
import { getLangInfo } from '../config/languages';

export function useSpeech({
  byokAzureKey, byokAzureRegion, tryConsumeTtsPoint, bumpTtsPoint,
}) {
  // 문장을 소리로 읽어주는 함수 (기기 내장 TTS) — Azure 실패/오프라인 폴백
  // 2026-06-11: Android System WebView는 SpeechSynthesisUtterance 미노출(Chromium #487255)이라
  // 기존 코드는 throw → "포인트 차감 후 무음"이었음. Android는 플러그인으로 분기.
  const handleSpeakFallback = (text, langCode) => {
    if (!text) return;
    const langInfo = getLangInfo(langCode);
    if (Capacitor.getPlatform() === 'android') {
      try { TextToSpeech.speak({ text, lang: langInfo?.tts || langCode || 'en' }).catch(() => {}); } catch { /* noop */ }
      return;
    }
    if (typeof SpeechSynthesisUtterance === 'undefined' || !window.speechSynthesis) return;
    const utterance = new SpeechSynthesisUtterance(text);
    if (langInfo) utterance.lang = langInfo.tts;
    window.speechSynthesis.speak(utterance);
  };

  // Azure Neural TTS — 모든 탭 공용 (실패 시 Web Speech API로 폴백)
  // TTS 음성 캐시: 동일 텍스트+언어 반복 재생 시 서버 호출 없이 캐시에서 재생
  const ttsCacheRef = useRef(new Map());
  const TTS_CACHE_MAX = 30; // 최대 캐시 항목 수

  // 빠른 연속 클릭 race 방지 — 같은 패턴이 ListeningTab에 이미 적용됨
  // (memory/changes-0416.md "Listening TTS race 근본해결: AbortController+세대토큰+탭이탈정지")
  // 콜드 스타트/네트워크 지연 시 사용자가 무반응 보고 다시 누르면 두 음성이 시차 두고 동시 재생되던 문제 해결.
  const ttsAbortRef = useRef(null); // 진행 중인 fetch 중단용
  const ttsAudioRef = useRef(null); // 현재 재생 중인 Audio (새 요청 시 중지)
  const ttsGenRef = useRef(0);      // 세대 토큰 — 응답 도착 시점에 stale 검출
  // 2026-06-11: 동일 cacheKey의 진행 중 Azure fetch 공유 — 같은 텍스트 연타 시
  // 이중 차감 + 이중 Azure 합성(둘 다 MISS 과금) 차단. cacheKey → Promise<Blob>
  const ttsInflightRef = useRef(new Map());
  // 2026-06-15: 듣기 포인트 차감(세션 단위 first-only). cacheKey 단위로 "이번 세션 차감됨" 기록 →
  //   같은 항목 반복 청취는 무료. 앱 재시작 시 리셋(세션 기준). opts.ttsCost 넘긴 호출(카드)만 대상.
  const ttsChargedRef = useRef(new Set());

  // [TTS 비용 절감 2026-06-09] 절충안 라우팅 — Web Speech(기기 내장/네트워크) 우선, "진짜 실패"만 Azure 폴백.
  //   목적: Azure Neural TTS 비용(5월 ₩25,498, 전체 63%) 절감.
  //   적용 범위(native 시도): Vocab 단어·예문·발음해부도, Listening 핵심단어·에세이 문장.
  //     (Listening 지문·대화 문장 = Azure 멀티보이스 유지 / Translation·Scene·Library·FreeTalking = Azure 유지)
  //   음성 선택: 해당 언어 매칭 중 네트워크(localService===false, 보통 Google/Apple 고품질) 우선 → 기본 → 첫 매칭.
  //   Azure 폴백 트리거(진짜 실패): 엔진 없음 / 해당 언어 음성 0개 / onerror. ("나쁘지만 재생되는" 음성은
  //     폴백 불가 — 저가폰 잔존 리스크는 target 제외로 합의 2026-06-09)
  //   차감: 엔진 무관 항상 1점(Trial, tryConsumeTtsPoint). onerror→Azure 폴백은 이미 차감됨 → _skipGate.
  //   웹 전용 — 네이티브 앱(Capacitor)은 Capgo 별도 배포 전까지 전부 Azure.
  const pickNativeVoice = (ttsLang) => {
    let voices = [];
    try { voices = window.speechSynthesis?.getVoices?.() || []; } catch { return null; }
    if (!voices.length) return undefined; // 아직 미로드 — 호출부가 voiceschanged 대기
    const want = String(ttsLang || '').toLowerCase();
    const prefix = want.slice(0, 2);
    const matches = voices.filter(v => {
      const l = v.lang?.toLowerCase() || '';
      return l === want || (prefix && l.startsWith(prefix));
    });
    if (!matches.length) return null; // 해당 언어 음성 없음 → Azure
    return matches.find(v => v.localService === false) // 네트워크(고품질) 우선
        || matches.find(v => v.default)
        || matches[0];
  };

  // TTS 라우팅 텔레메트리 비콘 (fire-and-forget) — native/azure-fallback portion 측정용 (서버 [TTSRoute] 로그)
  const beaconTtsRoute = (source, engine, langCode, extra = {}) => {
    try {
      const SERVER_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';
      authFetch(`${SERVER_URL}/api/tts/route-log`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        keepalive: true,
        body: JSON.stringify({
          source: source || 'tts',
          engine,
          lang: langCode,
          platform: (typeof window !== 'undefined' && window.Capacitor?.getPlatform?.()) || 'web',
          ...extra,
        }),
      }).catch(() => {});
    } catch { /* 텔레메트리 실패 무시 */ }
  };

  // [2026-06-10] 통합 TTS 재생 우선순위: ① 캐시(메모리/IndexedDB) → ② 네이티브 TTS → ③ Azure.
  //   ① 이미 Azure로 합성된 오디오가 있으면 그걸 재생 (무료, 과금 0).
  //   ② 없으면 네이티브 TTS(Web Speech / Android 플러그인) — 무료, **무차감**(학습 카드 복습 과금 부적절).
  //   ③ 네이티브도 안 되면 handleSpeak(Azure) — 포인트 1점 차감 + 합성 + IndexedDB 영속 저장.
  //      (③ 도달 = 저장 후 한 번도 연습/듣기 안 한 신규 합성 → 자연스러운 과금 시점)
  //   Vocab 단어·예문 / Listening / Translation / Library 카드 모두 공통 적용.
  const handleSpeakSmart = async (text, langCode, emotion, opts = {}) => {
    if (!text) return;
    // 진행 중 재생/요청 즉시 중단 (race) — handleSpeak와 동일 패턴
    const myGen = ++ttsGenRef.current;
    const isStale = () => myGen !== ttsGenRef.current;
    if (ttsAbortRef.current) { try { ttsAbortRef.current.abort(); } catch {} ttsAbortRef.current = null; }
    if (ttsAudioRef.current) {
      try { ttsAudioRef.current.pause(); ttsAudioRef.current.currentTime = 0; } catch {}
      ttsAudioRef.current = null;
    }
    try { window.speechSynthesis?.cancel?.(); } catch {}
    try { if (Capacitor.getPlatform() === 'android') TextToSpeech.stop().catch(() => {}); } catch {}

    const langInfo = getLangInfo(langCode);
    const ttsLang = langInfo?.tts || langCode;
    const src = opts.source;
    const cacheKey = `${langCode}:${emotion || ''}:${text}`; // handleSpeak와 동일 키

    const playCachedUrl = (url) => {
      const audio = new Audio(url);
      ttsAudioRef.current = audio;
      audio.onended = () => { if (ttsAudioRef.current === audio) ttsAudioRef.current = null; };
      // 손상 캐시 self-heal — 재생 실패 시 메모리+IDB 캐시 퇴출 후 네이티브 폴백 발화.
      //   (handleSpeak 의 캐시 분기엔 onerror 가 있으나 여기엔 없어, 손상 블롭이 영구 무음이던 버그.
      //    "wash" 등 특정 단어 캐시 손상 → onerror 없어 폴백/재합성 못 하던 사례 수정.)
      //   handleSpeakFallback = 순수 네이티브(Web Speech/Android plugin) → 캐시 우회·루프 없음.
      let healed = false;
      const healFromCorrupt = () => {
        if (healed || isStale()) return;
        healed = true;
        try { URL.revokeObjectURL(url); } catch {}
        ttsCacheRef.current.delete(cacheKey);  // 메모리 캐시 퇴출
        deleteCachedAudio(cacheKey);           // IDB 영속 캐시 퇴출(fire-and-forget) → 다음엔 재합성
        handleSpeakFallback(text, langCode);   // 무음 방지: 네이티브 즉시 발화
      };
      audio.onerror = healFromCorrupt;
      const p = audio.play();
      if (p) p.catch((err) => {
        // iOS autoplay 차단(NotAllowedError) = 제스처 부재 → 다음 클릭에 재시도(기존 UX 유지, 캐시 정상).
        //   재시도도 실패하면 진짜 재생불가 → self-heal.
        if (err && err.name === 'NotAllowedError') {
          document.addEventListener('click', () => {
            if (isStale()) return;
            const rp = audio.play();
            if (rp) rp.catch(() => healFromCorrupt());
          }, { once: true });
        } else {
          healFromCorrupt(); // autoplay 외 진짜 재생 실패(손상 블롭 등)
        }
      });
      bumpTtsPoint(src, langCode); // 캐시 적중(무료 재생) → TTS Point +1. 재생 시작 후 호출(재생 보장)
    };

    // ── ① 캐시 우선 (무료) ── 메모리 → IndexedDB
    if (ttsCacheRef.current.has(cacheKey)) { playCachedUrl(ttsCacheRef.current.get(cacheKey)); return; }
    if (!byokAzureKey) {
      try {
        const idbBlob = await getCachedAudio(cacheKey);
        if (idbBlob && !isStale()) {
          const url = URL.createObjectURL(idbBlob);
          if (ttsCacheRef.current.size >= TTS_CACHE_MAX) {
            const oldestKey = ttsCacheRef.current.keys().next().value;
            try { URL.revokeObjectURL(ttsCacheRef.current.get(oldestKey)); } catch {}
            ttsCacheRef.current.delete(oldestKey);
          }
          ttsCacheRef.current.set(cacheKey, url);
          beaconTtsRoute(src, 'idb-cache', langCode, { reason: 'idb-hit' }); // 사용량 모니터링(서버 0과금)
          playCachedUrl(url);
          return;
        }
      } catch { /* IndexedDB 실패 → 네이티브로 진행 */ }
    }
    if (isStale()) return; // 대기 중 사용자가 다른 재생 시작

    // ── 듣기 포인트 차감 (2026-06-15) ──
    //   카드(Vocab/Listening/Translation)가 opts.ttsCost 를 넘긴 경우에만 차감 대상.
    //   캐시 hit은 위에서 무료 return → 여기 도달 = "신규 청취". 세션 단위 first-only(항목별):
    //   같은 cacheKey 재청취는 무료(네이티브는 오디오 캐시가 없으므로 Set 으로 추적).
    //   엔진(네이티브/durable/Azure) 무관하게 동일하게 차감(포인트 경제 = 광고/구매 유도, Azure 비용과 무관).
    //   BYOK(자기 키)·_skipGate(이미 차감된 폴백)는 제외. 0점이면 차단+팝업 → 재생 안 함.
    if (opts.ttsCost != null && !opts._skipGate && !byokAzureKey) {
      if (!ttsChargedRef.current.has(cacheKey)) {
        if (!tryConsumeTtsPoint(opts.ttsCost)) return;
        ttsChargedRef.current.add(cacheKey);
      }
    }

    // ── seed 등 durable 콘텐츠: 네이티브 건너뛰고 Azure durable(Storage 저장·전원 공유) — Azure 무과금 ──
    //   품질 일관성 위해 seed 단어/문장은 첫 유저 Azure 합성→Storage→전원 재사용.
    //   포인트는 위에서 이미 차감했으므로 handleSpeak 의 게이트는 _skipGate 로 우회(이중차감 방지).
    if (opts.durable) {
        beaconTtsRoute(src, 'azure-durable', langCode, { reason: 'durable' });
        handleSpeak(text, langCode, emotion, { ...opts, _skipGate: true, durable: true });
        return;
    }

    // ── ③ Azure 폴백 헬퍼 (네이티브 실패 시) — handleSpeak가 합성 + IndexedDB 저장 담당 ──
    //   포인트는 smart 진입부에서 이미 ttsCost 차감(또는 ttsCost 없는 호출=무료)했으므로 _skipGate 로 우회.
    const azureFallback = (reason) => {
      beaconTtsRoute(src, 'azure-fallback', langCode, { reason });
      handleSpeak(text, langCode, emotion, { ...opts, _skipGate: true });
    };

    // ── ② 네이티브 TTS (무료·무차감) ──
    // Android: System WebView가 speechSynthesis 미노출(Chromium #487255) → 플러그인
    if (Capacitor.getPlatform() === 'android') {
      beaconTtsRoute(src, 'native', langCode, { voice: 'android-plugin', localService: true });
      try { TextToSpeech.stop().catch(() => {}); } catch {}
      TextToSpeech.speak({ text, lang: ttsLang || 'en' }).catch(() => { if (!isStale()) azureFallback('plugin-error'); });
      return;
    }
    // web/iOS: Web Speech
    if (typeof window === 'undefined' || !window.speechSynthesis || typeof SpeechSynthesisUtterance === 'undefined') {
      azureFallback('no-engine');
      return;
    }
    const speakWith = (voice) => {
      beaconTtsRoute(src, 'native', langCode, { voice: voice?.name, localService: voice?.localService });
      const u = new SpeechSynthesisUtterance(text);
      if (ttsLang) u.lang = ttsLang;
      if (voice) u.voice = voice;
      u.onerror = () => { if (!isStale()) azureFallback('onerror'); };
      try { window.speechSynthesis.speak(u); } catch { azureFallback('speak-throw'); }
    };

    const v = pickNativeVoice(ttsLang);
    if (v) { speakWith(v); return; }                 // 가용 voice 있음 → native
    if (v === null) { azureFallback('no-voice'); return; } // 언어 음성 없음 → Azure

    // v === undefined: voices 아직 미로드 → 1회 대기 후 재시도 (안전망 타임아웃 포함)
    let settled = false;
    const finish = () => {
      if (settled || isStale()) return;
      const v2 = pickNativeVoice(ttsLang);
      if (v2 === undefined) return; // 아직 미로드 — 타임아웃이 최종 처리
      settled = true;
      try { window.speechSynthesis.removeEventListener('voiceschanged', finish); } catch {}
      if (v2) speakWith(v2); else azureFallback('no-voice');
    };
    try { window.speechSynthesis.addEventListener('voiceschanged', finish); } catch {}
    setTimeout(() => {
      if (settled) return;
      settled = true;
      try { window.speechSynthesis.removeEventListener('voiceschanged', finish); } catch {}
      if (isStale()) return;
      const v3 = pickNativeVoice(ttsLang);
      if (v3) speakWith(v3); else azureFallback('voices-unloaded');
    }, 600);
  };

  const handleSpeak = async (text, langCode, emotion, opts = {}) => {
    if (!text) return;

    const cacheKey = `${langCode}:${emotion || ''}:${text}`;

    // 2026-06-11: 동일 텍스트 연타 — 진행 중인 같은 키의 합성을 공유 (이중 차감/이중 Azure 차단).
    // 기존 재생만 멈추고, in-flight fetch는 abort하지 않고 결과를 기다렸다가 캐시에서 재생.
    if (ttsInflightRef.current.has(cacheKey)) {
      const myGen = ++ttsGenRef.current;
      const isStale = () => myGen !== ttsGenRef.current;
      if (ttsAudioRef.current) {
        try { ttsAudioRef.current.pause(); ttsAudioRef.current.currentTime = 0; } catch {}
        ttsAudioRef.current = null;
      }
      try { window.speechSynthesis?.cancel(); } catch {}
      try { if (Capacitor.getPlatform() === 'android') TextToSpeech.stop().catch(() => {}); } catch {}
      try { await ttsInflightRef.current.get(cacheKey); } catch { return; /* 원요청 실패 — 그쪽 폴백이 처리 */ }
      if (isStale()) return;
      // 원요청 continuation이 먼저 실행되어 메모리 캐시를 채움 (microtask 등록 순서)
      const sharedUrl = ttsCacheRef.current.get(cacheKey);
      if (!sharedUrl) return;
      const audio = new Audio(sharedUrl);
      ttsAudioRef.current = audio;
      audio.onended = () => { if (ttsAudioRef.current === audio) ttsAudioRef.current = null; };
      audio.onerror = () => { if (!isStale()) handleSpeakFallback(text, langCode); };
      const p = audio.play();
      if (p) p.catch(() => document.addEventListener('click', () => { if (!isStale()) audio.play(); }, { once: true }));
      return;
    }

    // ⭐ 이전 요청/재생 즉시 중단 — "돌림노래" 방지
    if (ttsAbortRef.current) { try { ttsAbortRef.current.abort(); } catch {} ttsAbortRef.current = null; }
    if (ttsAudioRef.current) {
      try { ttsAudioRef.current.pause(); ttsAudioRef.current.currentTime = 0; } catch {}
      ttsAudioRef.current = null;
    }
    try { window.speechSynthesis?.cancel(); } catch {}
    // Android 플러그인 발화도 정지 — handleSpeakSmart(native)와 교차 사용 시 이중 재생 방지
    try { if (Capacitor.getPlatform() === 'android') TextToSpeech.stop().catch(() => {}); } catch {}

    const myGen = ++ttsGenRef.current;
    const isStale = () => myGen !== ttsGenRef.current;

    // 캐시 히트 — 서버 호출 없이 즉시 재생
    if (ttsCacheRef.current.has(cacheKey)) {
      const cachedUrl = ttsCacheRef.current.get(cacheKey);
      try {
        const audio = new Audio(cachedUrl);
        ttsAudioRef.current = audio;
        audio.onended = () => { if (ttsAudioRef.current === audio) ttsAudioRef.current = null; };
        audio.onerror = () => { if (!isStale()) handleSpeakFallback(text, langCode); };
        const p = audio.play();
        if (p) p.catch(() => document.addEventListener('click', () => { if (!isStale()) audio.play(); }, { once: true }));
        bumpTtsPoint(opts.source, langCode); // 캐시 적중(메모리) 무료 재생 → TTS Point +1. 재생 시작 후 호출
        return;
      } catch { /* 캐시 URL 만료 시 아래로 진행 */ }
    }

    // 영속 캐시(IndexedDB) 조회 — 2026-06-10: opts.saved 게이트 제거 → 모든 Azure 합성 대상.
    //   앱 재시작·세션 종료·날짜 변경 후에도 유지. 같은 텍스트 재생 시 Azure 호출 0(기기당 1회만 과금).
    //   (네이티브 폴백으로 Azure에 온 미저장 카드·반복청취 비용 누수 차단. BYOK는 자기 키라 제외. LRU500 용량관리)
    if (!byokAzureKey) {
      try {
        const idbBlob = await getCachedAudio(cacheKey);
        if (idbBlob && !isStale()) {
          const url = URL.createObjectURL(idbBlob);
          // 세션 메모리에도 승격 (LRU 상한 유지)
          if (ttsCacheRef.current.size >= TTS_CACHE_MAX) {
            const oldestKey = ttsCacheRef.current.keys().next().value;
            URL.revokeObjectURL(ttsCacheRef.current.get(oldestKey));
            ttsCacheRef.current.delete(oldestKey);
          }
          ttsCacheRef.current.set(cacheKey, url);
          beaconTtsRoute(opts.source, 'idb-cache', langCode, { reason: 'idb-hit' }); // 사용량 모니터링(서버 0과금)
          const audio = new Audio(url);
          ttsAudioRef.current = audio;
          audio.onended = () => { if (ttsAudioRef.current === audio) ttsAudioRef.current = null; };
          audio.onerror = () => { if (!isStale()) handleSpeakFallback(text, langCode); };
          const p = audio.play();
          if (p) p.catch(() => document.addEventListener('click', () => { if (!isStale()) audio.play(); }, { once: true }));
          bumpTtsPoint(opts.source, langCode); // 캐시 적중(IndexedDB 영속) 무료 재생 → TTS Point +1. 재생 시작 후 호출
          return;
        }
      } catch { /* IndexedDB 실패 → 네트워크로 진행 */ }
    }
    // 2026-06-11: IDB await 동안 다른 재생이 시작됐으면 여기서 중단 —
    // 이 가드가 없으면 stale 요청이 포인트 차감 + Azure fetch까지 진행했음
    if (isStale()) return;

    // 2026-06-07: 신규 합성(서버 fetch) 전 포인트 게이트 — 캐시 hit은 위에서 이미 return(무료).
    //   Trial 0점이면 차단 + 포인트부족 팝업. BYOK는 자기 키라 통과. Pro/Premium 무료 통과.
    //   _skipGate = 호출측에서 이미 차감된 폴백 경로 (예: Listening onTtsGate 차감 후 실패 폴백).
    if (!opts._skipGate && !byokAzureKey && !tryConsumeTtsPoint()) return;

    const ac = new AbortController();
    ttsAbortRef.current = ac;

    const SERVER_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';
    // in-flight 등록 — 같은 키 연타가 이 fetch를 공유
    const fetchPromise = (async () => {
      const res = await authFetch(`${SERVER_URL}/api/azure-tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          langCode,
          emotion: emotion || undefined,
          byokAzureKey: byokAzureKey || undefined,
          byokAzureRegion: byokAzureRegion || undefined,
          // durable: 고정/공통 콘텐츠(온보딩 등) — 서버 영속(Storage) write-through 캐시 사용
          durable: opts.durable || undefined,
        }),
        signal: ac.signal,
      });
      if (!res.ok) throw new Error(`Azure TTS ${res.status}`);
      return res.blob();
    })();
    if (!byokAzureKey) ttsInflightRef.current.set(cacheKey, fetchPromise);
    try {
      const blob = await fetchPromise;
      const url = URL.createObjectURL(blob);

      // 캐시에 저장 (LRU: 오래된 항목 제거) — stale이어도 캐시는 저장(다음 호출에서 재사용)
      if (ttsCacheRef.current.size >= TTS_CACHE_MAX) {
        const oldestKey = ttsCacheRef.current.keys().next().value;
        const oldUrl = ttsCacheRef.current.get(oldestKey);
        URL.revokeObjectURL(oldUrl);
        ttsCacheRef.current.delete(oldestKey);
      }
      ttsCacheRef.current.set(cacheKey, url);

      // 영속 캐시(IndexedDB)에도 저장 — 2026-06-10: 모든 Azure 합성 저장(opts.saved 게이트 제거).
      //   재시작·세션종료·날짜변경 후 재청취 시 Azure 0. fire-and-forget. (BYOK 제외, LRU500 용량관리)
      if (!byokAzureKey) putCachedAudio(cacheKey, blob);

      // ⭐ 응답 도착 시점에 stale이면 재생 skip (사용자가 그동안 다른 버튼 눌렀음)
      if (isStale()) return;

      const audio = new Audio(url);
      ttsAudioRef.current = audio;
      audio.onended = () => { if (ttsAudioRef.current === audio) ttsAudioRef.current = null; };
      // 캐시된 URL은 revokeObjectURL 안 함 (재사용 위해)
      audio.onerror = (err) => {
        console.warn('[TTS] Audio play error:', err);
        if (!isStale()) handleSpeakFallback(text, langCode);
      };
      const playPromise = audio.play();
      if (playPromise) {
        playPromise.catch(() => {
          document.addEventListener('click', () => { if (!isStale()) audio.play(); }, { once: true });
        });
      }
    } catch (e) {
      if (e?.name === 'AbortError') return; // 의도적 중단 — 무시
      if (isStale()) return;
      console.warn('[TTS] Azure failed:', e.message);
      handleSpeakFallback(text, langCode);
    } finally {
      ttsInflightRef.current.delete(cacheKey);
      if (ttsAbortRef.current === ac) ttsAbortRef.current = null;
    }
  };

  // 읽어 주는 소리를 지금 멈춘다(받아 오는 중인 요청 포함). 통역 화면이 떠날 때 쓴다 —
  //   아이폰에서 재생 중에 오디오 세션을 닫으면 끊김·오류가 날 수 있어, 세션을 닫기 전에 먼저 부른다.
  const stopSpeaking = () => {
    ttsGenRef.current++; // 받아 오는 중이던 요청이 도착해도 재생하지 않게
    if (ttsAbortRef.current) { try { ttsAbortRef.current.abort(); } catch { /* noop */ } ttsAbortRef.current = null; }
    if (ttsAudioRef.current) {
      try { ttsAudioRef.current.pause(); ttsAudioRef.current.currentTime = 0; } catch { /* noop */ }
      ttsAudioRef.current = null;
    }
    try { window.speechSynthesis?.cancel?.(); } catch { /* noop */ }
    try { if (Capacitor.getPlatform() === 'android') TextToSpeech.stop().catch(() => {}); } catch { /* noop */ }
  };

  return {
    ttsChargedRef, beaconTtsRoute, handleSpeakSmart, handleSpeak, stopSpeaking,
  };
}
