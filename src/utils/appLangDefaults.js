// 앱을 처음 켰을 때의 언어 기본값. (App.jsx 에서 옮김 — 2026-12-19, 내용 변화 없음)
import { SUPPORTED_LANGUAGES, ALL_LANGUAGES } from '../config/languages';

// 브라우저/기기 언어를 감지하여 지원 언어 코드로 변환
export const detectBrowserSourceLang = () => {
  try {
    const browserLang = (navigator.language || navigator.userLanguage || 'en').toLowerCase();
    if (browserLang.startsWith('zh')) return 'zh-CN';
    const matched = SUPPORTED_LANGUAGES.find(l => browserLang.startsWith(l.code.toLowerCase()));
    return matched?.code || 'en';
  } catch (e) { return 'en'; }
};

// source 언어에 따른 스마트 기본 target 설정
export const getDefaultTargetLangs = (src) => src === 'en' ? ['ko'] : ['en'];

export const languageNames = Object.fromEntries(ALL_LANGUAGES.map(l => [l.code, l.name]));
