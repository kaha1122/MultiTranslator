// 아래 탭 줄의 순서·아이콘. (App.jsx 에서 옮김 — 2026-12-19, 내용 변화 없음. 화면을 그릴 때마다 새로 만들던 것을 한 번만 만든다)
import { Languages, Sparkles, Youtube, BookOpen, BarChart3, Home, Headphones, MessageCircle } from 'lucide-react';

// 메인 탭 순서 — 하단 nav + 상단 타이틀바 양쪽이 참조
// Phase 1 네비 개편: Vocab·Listening은 단계학습(홈 계단)으로만 진입, Video 잠정삭제, Stats는 사이드바.
// 하단 네비 = 홈 / 단어장(Library) / 번역기 / Free Talking(scene)
export const TAB_ORDER = ['home', 'library', 'translation', 'scene'];
// 2026-05-04: emoji → lucide-react 컴포넌트로 통일 (사이드바와 일관성 + CSS color 토글 가능)
// 2026-05-08: scene 아이콘 → MessageCircle + amber #f59e0b (Free Talking NEW 강조, 사이드바와 동일)
export const TAB_STYLE = {
  home:        { Icon: Home,          color: '#00a884' },
  vocab:       { Icon: BookOpen,      color: '#059669' },
  scene:       { Icon: MessageCircle, color: '#f59e0b' },
  listening:   { Icon: Headphones,    color: '#7c3aed' },
  translation: { Icon: Languages,     color: '#d97706' },
  video:       { Icon: Youtube,       color: '#e11d48' },
  library:     { Icon: Sparkles,      color: '#0891b2' },
  stats:       { Icon: BarChart3,     color: '#6366f1' },
};
// nav.* 라벨에서 "00." / "01." 등 번호 prefix 제거 (legacy — 5/4 i18n 정리 후 no-op이지만 안전망)
export const stripNavPrefix = (s) => (s ? String(s).replace(/^\d{1,2}\.\s*/, '') : s);
