import { getAuth } from 'firebase/auth';

// Firebase ID Token을 가져오는 헬퍼
export async function getIdToken() {
    const user = getAuth().currentUser;
    if (!user) return null;
    return user.getIdToken();
}

// 응답을 기다리는 기본 한도.
//   전에는 한도가 없어서, 연결이 조용히 끊기면(지하철·와이파이 전환 등) 돌아가는 표시가 영영 멈추지 않았다.
//   서버 앞단이 100초쯤에서 요청을 끊으므로 그보다 조금 짧게 잡았다 — 지금 성공하는 요청은 그대로 성공하고,
//   답이 영영 안 오던 경우만 오류로 끝난다. 더 짧게 끊고 싶은 요청은 options.timeoutMs 로 따로 준다(0 = 한도 없음).
export const DEFAULT_FETCH_TIMEOUT_MS = 90000;

// fetch + 제한 시간. 한도를 넘기면 name 이 'TimeoutError' 인 오류를 던진다.
//   호출한 쪽이 넘긴 signal 로 끊은 경우는 예전과 똑같이 'AbortError' 다(사용자가 취소한 것과 구분하려고 이름을 다르게 둠).
export async function fetchWithTimeout(url, options = {}) {
    const { timeoutMs = DEFAULT_FETCH_TIMEOUT_MS, signal: callerSignal, ...rest } = options;
    if (!(timeoutMs > 0) || typeof AbortController === 'undefined') {
        return fetch(url, callerSignal ? { ...rest, signal: callerSignal } : rest);
    }
    const controller = new AbortController();
    let timedOut = false;
    if (callerSignal) {
        // 호출한 쪽의 취소를 그대로 전달한다. 응답 본문을 받는 중의 취소도 살아 있어야 해서 리스너는 떼지 않는다.
        if (callerSignal.aborted) controller.abort(callerSignal.reason);
        else callerSignal.addEventListener('abort', () => controller.abort(callerSignal.reason), { once: true });
    }
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    try {
        return await fetch(url, { ...rest, signal: controller.signal });
    } catch (e) {
        if (timedOut) {
            const err = new Error('Request timed out');
            err.name = 'TimeoutError';
            err.cause = e;
            throw err;
        }
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

// Authorization 헤더를 포함한 fetch 래퍼 (제한 시간 포함 — fetchWithTimeout)
export async function authFetch(url, options = {}) {
    const token = await getIdToken();
    const headers = {
        ...options.headers,
        ...(token && { Authorization: `Bearer ${token}` }),
    };
    return fetchWithTimeout(url, { ...options, headers });
}

// axios용 Authorization 헤더 생성
export async function getAuthHeaders() {
    const token = await getIdToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
}
