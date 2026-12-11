// ── KdramaAnyLang Threads 자동 답글 기동기(2026-12-05 사용자 결정) ─────────────────────────
// 답글 작업 자체는 GitHub Actions(kaha1122/kdl-threads-reply, threads-reply.yml)에서 돈다.
// GitHub schedule이 등록 후 몇 시간째 한 번도 발화하지 않아(12/5 05·07·09시 실행 0건),
// 매시간 도는 Render Cron(재참여 크론, routes/reengagement.js)에 체이닝해 workflow_dispatch로 기동한다.
// - 발화: 3시간마다(UTC 0·3·6…21시 = KST 9·12·15·18·21·0·3·6시) 1회 — 12/11 사용자 결정(Actions 무료 2,000분 안).
//   12/5~12/10은 2시간마다(KST 홀수 시). 같은 프로세스에서 같은 시각 중복 발화는 막는다.
// - 토큰: THREADS_REPLY_GH_TOKEN(우선) 또는 GH_DISPATCH_TOKEN(fine-grained PAT, kdl-threads-reply Actions write 필요).
//   둘 다 없으면 조용히 skip. 실패해도 재참여 크론에는 영향 없음(fire-and-forget).
// - 🛑 2026-12-11 전면 중지(답글 계정 _ru·_es 막힘): 기본 꺼짐. 다시 켜려면 env THREADS_REPLY_TRIGGER=on
//   + GitHub 워크플로 enable(gh workflow enable threads-reply -R kaha1122/kdl-threads-reply) — 사용자 결정 후에만.
const DISPATCH_URL = 'https://api.github.com/repos/kaha1122/kdl-threads-reply/actions/workflows/threads-reply.yml/dispatches';

let lastFiredSlot = null;

function slotOf(now) {
    // UTC 3의 배수 시 = KST 0·3·6·9·12·15·18·21시. 슬롯 키는 UTC 날짜+시.
    const h = now.getUTCHours();
    if (h % 3 !== 0) return null;
    return now.toISOString().slice(0, 13);
}

async function runThreadsReplyTrigger(now = new Date(), { dryRun = false } = {}) {
    if (process.env.THREADS_REPLY_TRIGGER !== 'on') return { skipped: 'off' };
    const slot = slotOf(now);
    if (!slot) return { skipped: 'hour' };
    if (lastFiredSlot === slot) return { skipped: 'dup', slot };
    const token = process.env.THREADS_REPLY_GH_TOKEN || process.env.GH_DISPATCH_TOKEN;
    if (!token) return { skipped: 'no-token', slot };
    if (dryRun) return { would: true, slot };
    lastFiredSlot = slot;
    const r = await fetch(DISPATCH_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'multitranslator-threads-reply-cron',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ ref: 'main' }),
        signal: AbortSignal.timeout(8000),
    });
    if (r.status !== 204) {
        lastFiredSlot = null; // 다음 크론(같은 시각 재시도 시) 다시 시도 가능
        const body = await r.text().catch(() => '');
        return { fired: false, slot, status: r.status, body: body.slice(0, 200) };
    }
    return { fired: true, slot };
}

module.exports = { runThreadsReplyTrigger, slotOf };
