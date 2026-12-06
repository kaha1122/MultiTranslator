#!/usr/bin/env node
// routes/kaha.js 회귀 테스트 — 실제 Gemini 호출 없음(axios.post 를 가짜로 바꿔 끼운다).
//   cd server && node scripts/test-kaha-route.js
// 확인하는 것: 토큰 미설정 시 503(fail-closed) · 토큰 불일치 401 · 입력 검증 ·
//   모델 content(parts) 무손상 통과(thoughtSignature 포함) · 키가 URL이 아닌 헤더로 감 ·
//   일시 오류 재시도/폴백 · 검색 출처 추출.
'use strict';
const http = require('http');
const express = require('express');
const axios = require('axios');

process.env.GEMINI_API_KEY = 'test-key-not-real';
delete process.env.KAHA_TOKEN;

const calls = [];
let responder = null;
axios.post = async (url, body, opts) => {
    calls.push({ url, body, headers: opts?.headers || {} });
    return responder(url, body);
};

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(require('../routes/kaha'));

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
    if (cond) { pass++; console.log(`  ok   ${name}`); }
    else { fail++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`); }
}

function request(server, method, path, { token, body } = {}) {
    return new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request({
            host: '127.0.0.1', port: server.address().port, path, method,
            headers: {
                ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
                ...(token ? { 'x-kaha-token': token } : {}),
            },
        }, (res) => {
            let buf = '';
            res.on('data', (d) => { buf += d; });
            res.on('end', () => { let json = null; try { json = JSON.parse(buf); } catch { /* 비 JSON */ } resolve({ status: res.statusCode, json }); });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

const httpError = (status, message) => Object.assign(new Error(message), { response: { status, data: { error: { message } } } });

(async () => {
    const server = app.listen(0);
    const TOKEN = 'a'.repeat(48);
    const userTurn = [{ role: 'user', parts: [{ text: '오늘 일정 알려 줘' }] }];

    console.log('인증');
    let r = await request(server, 'GET', '/api/kaha/ping', { token: TOKEN });
    check('토큰 env 미설정 → 503', r.status === 503 && r.json?.error === 'kaha_not_configured');
    process.env.KAHA_TOKEN = TOKEN;
    r = await request(server, 'GET', '/api/kaha/ping');
    check('토큰 없음 → 401', r.status === 401);
    r = await request(server, 'GET', '/api/kaha/ping', { token: 'b'.repeat(48) });
    check('토큰 불일치 → 401', r.status === 401);
    r = await request(server, 'GET', '/api/kaha/ping', { token: TOKEN.slice(0, 10) });
    check('길이 다른 토큰 → 401', r.status === 401);
    r = await request(server, 'GET', '/api/kaha/ping', { token: TOKEN });
    check('올바른 토큰 → 200', r.status === 200 && r.json?.ok === true && typeof r.json?.model === 'string');
    r = await request(server, 'POST', '/api/kaha/chat', { body: { contents: userTurn } });
    check('chat 무토큰 → 401 (Gemini 호출 0)', r.status === 401 && calls.length === 0);

    console.log('입력 검증');
    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: {} });
    check('contents 없음 → 400', r.status === 400);
    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: { contents: [{ role: 'system', parts: [{ text: 'x' }] }] } });
    check('알 수 없는 role → 400', r.status === 400);
    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: { contents: userTurn, tools: 'nope' } });
    check('tools 형식 오류 → 400', r.status === 400);
    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: { contents: [{ role: 'user', parts: [{ text: 'x'.repeat(700000) }] }] } });
    check('너무 큰 요청 → 413', r.status === 413);
    check('검증 실패는 Gemini 호출 0', calls.length === 0);

    console.log('중계');
    const modelParts = [{ functionCall: { name: 'calendar_list', args: { date: '2026-12-06' } }, thoughtSignature: 'SIG+abc/123==' }];
    responder = () => ({ data: { candidates: [{ content: { role: 'model', parts: modelParts }, finishReason: 'STOP' }], usageMetadata: { totalTokenCount: 42 } } });
    const decl = [{ name: 'calendar_list', description: '일정 조회', parameters: { type: 'object', properties: { date: { type: 'string' } } } }];
    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: { contents: userTurn, tools: decl, system: '너는 카하다.' } });
    check('chat 200', r.status === 200);
    check('parts 무손상 통과(thoughtSignature 포함)', JSON.stringify(r.json?.content?.parts) === JSON.stringify(modelParts));
    const c = calls[calls.length - 1];
    check('키는 헤더로, URL에는 없음', c.headers['x-goog-api-key'] === 'test-key-not-real' && !c.url.includes('key='));
    check('함수 선언·시스템 지침 전달', c.body.tools?.[0]?.functionDeclarations?.[0]?.name === 'calendar_list' && c.body.systemInstruction?.parts?.[0]?.text === '너는 카하다.');
    check('기본 모델 사용', /\/gemini-3\.1-flash-lite:generateContent$/.test(c.url), c.url);

    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: { contents: userTurn, model: 'gemini-9-test' } });
    check('body.model 반영', calls[calls.length - 1].url.includes('/gemini-9-test:generateContent'));
    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: { contents: userTurn, model: '../evil' } });
    check('이상한 모델 이름은 기본값으로', calls[calls.length - 1].url.includes('/gemini-3.1-flash-lite:'));

    console.log('오류 처리');
    let n = 0;
    calls.length = 0;
    responder = () => { n++; if (n < 2) throw httpError(503, 'overloaded'); return { data: { candidates: [{ content: { parts: [{ text: '네' }] } }] } }; };
    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: { contents: userTurn } });
    check('503 한 번 뒤 재시도 성공', r.status === 200 && calls.length === 2);

    calls.length = 0;
    responder = () => { throw httpError(503, 'overloaded'); };
    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: { contents: userTurn } });
    check('계속 503 → 같은 모델 2회 + 전역 모델 1회 뒤 503', r.status === 503 && calls.length === 3 && calls[2].url.includes('/gemini-2.5-flash-lite:'), `status=${r.status} calls=${calls.length}`);

    calls.length = 0;
    responder = () => { throw httpError(400, 'bad request'); };
    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: { contents: userTurn } });
    check('400은 재시도 없이 502', r.status === 502 && calls.length === 1);

    responder = () => ({ data: { candidates: [{ finishReason: 'SAFETY' }] } });
    r = await request(server, 'POST', '/api/kaha/chat', { token: TOKEN, body: { contents: userTurn } });
    check('빈 응답 → 502 ai_empty', r.status === 502 && r.json?.error === 'ai_empty');

    console.log('검색');
    responder = () => ({ data: { candidates: [{
        content: { parts: [{ text: '서울은 ' }, { text: '맑음' }] },
        groundingMetadata: { groundingChunks: [{ web: { uri: 'https://a.example/1', title: 'A' } }, { web: { uri: 'https://a.example/1', title: 'A' } }, { web: { uri: 'https://b.example/2', title: 'B' } }] },
    }] } });
    r = await request(server, 'POST', '/api/kaha/search', { token: TOKEN, body: { query: '서울 날씨' } });
    check('search 200 + 본문 합치기', r.status === 200 && r.json?.text === '서울은 맑음');
    check('출처 중복 제거', r.json?.sources?.length === 2);
    check('검색 도구 지정', !!calls[calls.length - 1].body.tools?.[0]?.google_search);
    r = await request(server, 'POST', '/api/kaha/search', { token: TOKEN, body: { query: '' } });
    check('빈 검색어 → 400', r.status === 400);

    server.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
