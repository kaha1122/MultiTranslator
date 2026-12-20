// Azure Speech 키·리전 짝 맞추기 (2026-12-19)
//
// 예전에는 키와 리전을 따로따로 "사용자 값 || 서버 값" 으로 골랐다. 그래서 요청에 리전만 넣어 보내면
// "서버 키 + 요청이 정한 리전" 조합이 만들어졌고, 리전 값이 주소(https://<리전>.tts.speech…)에 그대로
// 들어가므로 리전 자리에 다른 호스트를 적으면 서버의 Azure 키가 그쪽으로 전송될 수 있었다.
//
// 규칙:
//   1) 사용자 키가 없으면 사용자 리전은 무시한다 → 서버 키는 언제나 서버 리전과만 짝이 된다.
//   2) 사용자 키가 있으면 그 키와 함께 사용자 리전을 쓰되, 리전은 Azure 리전 이름 모양
//      (영문 소문자·숫자만, 예: eastasia, koreacentral, westus2)일 때만 받는다.
//   3) 사용자 키는 있는데 리전이 비어 있으면 예전처럼 서버 리전을 쓴다(사용자 키만 나가므로 안전).

const REGION_RE = /^[a-z][a-z0-9]{2,39}$/;
const KEY_RE = /^[\x21-\x7e]{8,256}$/; // 공백·줄바꿈 없는 ASCII (헤더에 그대로 실리는 값)

function normalizeRegion(value) {
    if (typeof value !== 'string') return '';
    // "East Asia", "east-asia" 처럼 적은 값은 Azure 이름 모양으로 맞춰 준다.
    return value.trim().toLowerCase().replace(/[\s_-]+/g, '');
}

/**
 * @returns {{key:string, region:string, byok:boolean} | {error:string}}
 */
function resolveAzureCreds(userKey, userRegion, serverKey, serverRegion) {
    const key = typeof userKey === 'string' ? userKey.trim() : '';
    if (!key) {
        return { key: serverKey, region: serverRegion, byok: false };
    }
    if (!KEY_RE.test(key)) return { error: 'invalid_azure_key' };
    if (userRegion == null || userRegion === '') {
        return { key, region: serverRegion, byok: true };
    }
    const region = normalizeRegion(userRegion);
    if (!REGION_RE.test(region)) return { error: 'invalid_azure_region' };
    return { key, region, byok: true };
}

module.exports = { resolveAzureCreds, normalizeRegion };
