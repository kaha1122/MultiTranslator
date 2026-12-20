// 뒤에서 만들고 있는 결과(Promise)를 잠깐 맡아 두는 자리.
//   "빠른 답을 먼저 돌려주고, 느린 것(코칭)은 표(token)로 나중에 찾아가게" 하는 경로가 같이 쓴다.
//     · 발음 평가: 점수 먼저 → 코칭 팁은 /api/pron-coach
//     · 프리토킹: 상대역 답 먼저 → 말 고치기·코칭은 /api/converse-coach
//
//   서버가 1대라 메모리에 둔다. 서버가 다시 뜨면 맡아 둔 것은 사라지고, 앱은 그 결과 없이 계속 간다.
//   서버를 여러 대로 늘리면 이 자리는 공용 저장소로 옮겨야 한다.
const crypto = require('crypto');

function createStash({ ttlMs = 3 * 60 * 1000, max = 500 } = {}) {
    const items = new Map(); // token → { uid, promise, expires }  (넣은 순서 = 만료 순서)

    function put(uid, promise) {
        const now = Date.now();
        for (const [k, v] of items) {
            if (v.expires > now) break;
            items.delete(k);
        }
        while (items.size >= max) items.delete(items.keys().next().value);
        const token = crypto.randomBytes(18).toString('base64url');
        items.set(token, { uid, promise, expires: now + ttlMs });
        return token;
    }

    // 없는 표·시간 지난 표·남의 표는 모두 null — 표가 있는지조차 알려 주지 않는다.
    function get(token, uid) {
        if (typeof token !== 'string' || !token) return null;
        const entry = items.get(token);
        if (!entry || entry.expires <= Date.now() || entry.uid !== uid) return null;
        return entry.promise;
    }

    /** 맡긴 결과를 waitMs 까지만 기다린다. 그 안에 안 끝나면 fallback 을 돌려준다. */
    async function wait(promise, waitMs, fallback) {
        let timer;
        try {
            return await Promise.race([
                promise,
                new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), waitMs); }),
            ]);
        } finally {
            clearTimeout(timer);
        }
    }

    return { put, get, wait, size: () => items.size };
}

module.exports = { createStash };
