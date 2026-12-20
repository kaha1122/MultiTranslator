// async 핸들러 예외 안전망 (2026-12-19)
//
// Express 4 는 async 핸들러가 던진 예외(=거부된 promise)를 잡지 않는다. 그러면 Node 가
// "처리되지 않은 거부"로 보고 프로세스를 끝내 버려, 잘못된 입력 한 건이 서버 전체를 재시작시키고
// 그 순간 처리 중이던 다른 사용자의 요청까지 끊긴다.
//
// 여기서는 Express 4 의 Layer(미들웨어·핸들러 한 칸)가 핸들러를 부르는 자리를 감싸,
// 핸들러가 promise 를 돌려주면 그 거부를 next(err) 로 넘긴다 → index.js 맨 끝의 에러 미들웨어가
// JSON 500 으로 응답한다. 새 패키지 없이 같은 일을 하는 작은 구현이다.
// Express 5 는 이 처리를 스스로 하므로 건드리지 않는다.

function installAsyncGuard() {
    let major = 0;
    try { major = parseInt(require('express/package.json').version, 10); } catch (_) { /* noop */ }
    if (major !== 4) {
        console.log(`[asyncGuard] Express ${major || '?'} — 건너뜀(4 전용)`);
        return false;
    }
    let Layer;
    try { Layer = require('express/lib/router/layer'); } catch (e) {
        console.warn('[asyncGuard] Layer 를 찾지 못해 건너뜀:', e.message);
        return false;
    }
    if (typeof Layer.prototype.handle_request !== 'function') {
        console.warn('[asyncGuard] handle_request 가 없어 건너뜀');
        return false;
    }
    if (Layer.prototype.handle_request.__asyncGuard) return true; // 이미 설치됨

    const guarded = function handle(req, res, next) {
        const fn = this.handle;
        if (fn.length > 3) return next(); // 에러 미들웨어 모양 — 원래 동작 그대로 건너뜀
        try {
            const ret = fn(req, res, next);
            if (ret && typeof ret.then === 'function') {
                ret.then(undefined, (err) => next(err || new Error('handler rejected')));
            }
        } catch (err) {
            next(err);
        }
    };
    guarded.__asyncGuard = true;
    Layer.prototype.handle_request = guarded;
    return true;
}

// 라우트 뒤(맨 끝)에 붙이는 JSON 에러 미들웨어.
//   - 본문 파서 오류(잘못된 JSON·용량 초과), 업로드 오류(multer)는 4xx 로.
//   - 그 밖의 예외는 500. 내부 메시지·스택은 응답에 싣지 않고 로그에만 남긴다.
// eslint-disable-next-line no-unused-vars
function jsonErrorHandler(err, req, res, next) {
    const where = `${req.method} ${req.originalUrl ? req.originalUrl.split('?')[0] : ''}`;
    if (res.headersSent) {
        // 응답이 이미 나간 뒤의 예외 — 보낼 수 있는 것이 없으니 기록만 한다.
        console.error(`[UnhandledRoute] ${where} (응답 후) —`, err?.stack || err);
        return;
    }
    if (err && err.name === 'MulterError') {
        const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
        return res.status(status).json({ error: status === 413 ? 'File too large' : 'Invalid upload' });
    }
    const status = Number(err?.status || err?.statusCode);
    if (status >= 400 && status < 500) {
        // body-parser 가 붙여 주는 4xx (entity.parse.failed / entity.too.large 등)
        return res.status(status).json({ error: status === 413 ? 'Request too large' : 'Bad request' });
    }
    console.error(`[UnhandledRoute] ${where} —`, err?.stack || err);
    return res.status(500).json({ error: 'Internal server error' });
}

// 요청 밖에서 떠도는 promise 거부(결과를 기다리지 않고 던져 둔 작업 등)로 프로세스가 죽지 않게 기록만 한다.
// 동기 예외(uncaughtException)는 상태를 믿을 수 없으므로 기본 동작(종료 → Render 재시작)을 그대로 둔다.
function installProcessGuards() {
    if (process.__rejectionGuardInstalled) return;
    process.__rejectionGuardInstalled = true;
    process.on('unhandledRejection', (reason) => {
        console.error('[unhandledRejection]', reason?.stack || reason);
    });
}

module.exports = { installAsyncGuard, jsonErrorHandler, installProcessGuards };
