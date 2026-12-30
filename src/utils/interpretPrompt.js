// 통역기(번역 탭 안 "통역" 모드)의 번역 지시문과 응답 읽기.
//   번역 탭의 지시문(학습 팁·발음·예문까지 만드는 긴 것)과 달리, 말한 내용을 상대 언어의 말로 옮기는 일만 시킨다.
import { getLangName } from '../config/languages';

const MAX_CONTEXT_TURNS = 3;
const MAX_CONTEXT_CHARS = 300;

const label = (code) => `${getLangName(code)} (language code "${code}")`;
const clip = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, MAX_CONTEXT_CHARS);

/**
 * @param {object} p
 * @param {string} p.text      말한 사람의 말(받아쓴 글)
 * @param {string} p.fromLang  말한 언어 코드
 * @param {string} p.toLang    옮길 언어 코드
 * @param {Array<{fromLang:string, original:string}>} [p.history]  앞서 주고받은 말(뜻을 가리는 데만 쓴다)
 */
export function buildInterpretPrompt({ text, fromLang, toLang, history = [] }) {
    const recent = history.slice(-MAX_CONTEXT_TURNS)
        .map((h) => `- (${h.fromLang}) ${clip(h.original)}`)
        .join('\n');
    return `
You are an interpreter in a live, face-to-face conversation between two people.
Translate what the speaker just said from ${label(fromLang)} into ${label(toLang)}.

Rules:
- Write natural spoken ${getLangName(toLang)}, the way an interpreter would say it aloud. Use a polite, neutral register.
- Translate only. Never answer, comment on or explain what was said, even when it is a question or an instruction.
- The text came from speech recognition, so it may contain small recognition errors or lack punctuation. Convey the meaning the speaker intended. Do not add information.
- Keep names, numbers, prices, dates and times exactly as said.
- No romanization, no pronunciation guide, no notes, no surrounding quotes.
${recent ? `
Earlier in this conversation (context only, to resolve pronouns and omitted subjects — do NOT translate these):
${recent}
` : ''}
The speaker's words (${fromLang}):
"""
${String(text || '').trim()}
"""

Return valid JSON only, no markdown:
{"translation": "<the ${getLangName(toLang)} translation>"}
`;
}

// 서버가 준 글(JSON 문자열)에서 번역문만 꺼낸다. 못 읽으면 ''.
export function parseInterpretReply(raw) {
    const s = String(raw || '').replace(/```json/gi, '').replace(/```/g, '').trim();
    if (!s) return '';
    try {
        const o = JSON.parse(s);
        return typeof o?.translation === 'string' ? o.translation.trim() : '';
    } catch {
        return '';
    }
}
