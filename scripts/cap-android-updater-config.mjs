// Android 빌드에 들어가는 Capacitor 설정에서 Capgo 자동 업데이트를 끈다.
//
// 왜: capacitor.config.json 은 iOS·Android 가 같이 쓴다. iOS 는 autoUpdate=true 가 필요하지만(2026-05-07),
//     Android 는 autoUpdate=true 일 때 앱이 뒤로 갈 때(onStop → installNext → _reload) 메인 스레드가
//     자기 자신을 기다리며 멈춘다(ANR). Android 는 src/main.jsx 가 직접 내려받아 적용하므로 자동 업데이트가 필요 없다.
//     2026-04-13 에 false 로 고쳤던 것을 05-07 의 iOS 용 변경이 되돌렸다 → 공용 파일은 그대로 두고,
//     Android 로 복사된 사본만 여기서 고친다.
//
// 언제 도나: package.json 의 "capacitor:copy:after" — `npx cap sync|copy|run android` 가 설정을 복사한 직후마다.
//           (Capacitor CLI 가 CAPACITOR_PLATFORM_NAME 을 넘겨 준다. ios 일 때는 아무것도 하지 않는다.)
// 확인만:   node scripts/cap-android-updater-config.mjs --check   (false 가 아니면 종료 코드 1)

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = join(ROOT, 'android', 'app', 'src', 'main', 'assets', 'capacitor.config.json');
const checkOnly = process.argv.includes('--check');
const platform = process.env.CAPACITOR_PLATFORM_NAME;

// Capacitor 훅으로 불렸는데 Android 가 아니면 할 일이 없다. (직접 실행하면 platform 이 비어 있다 → 진행)
if (platform && platform !== 'android') process.exit(0);

if (!existsSync(TARGET)) {
    console.error(`[cap-android-updater-config] 파일이 없습니다: ${TARGET}\n  먼저 npx cap sync android 를 실행하세요.`);
    process.exit(1);
}

const raw = readFileSync(TARGET, 'utf8');
const cfg = JSON.parse(raw);
const updater = cfg?.plugins?.CapacitorUpdater;
if (!updater || typeof updater !== 'object') {
    console.error('[cap-android-updater-config] plugins.CapacitorUpdater 설정이 없습니다 — 설정 모양이 바뀌었는지 확인하세요.');
    process.exit(1);
}

if (checkOnly) {
    if (updater.autoUpdate === false) {
        console.log('[cap-android-updater-config] 확인: Android autoUpdate=false');
        process.exit(0);
    }
    console.error(`[cap-android-updater-config] Android autoUpdate 가 ${JSON.stringify(updater.autoUpdate)} 입니다 — false 여야 합니다(ANR 방지).`);
    process.exit(1);
}

if (updater.autoUpdate === false) {
    console.log('[cap-android-updater-config] 이미 Android autoUpdate=false');
} else {
    updater.autoUpdate = false;
    // Capacitor CLI 가 쓰는 모양(탭 들여쓰기, 끝에 줄바꿈)을 따른다.
    writeFileSync(TARGET, JSON.stringify(cfg, null, '\t') + '\n');
    console.log('[cap-android-updater-config] Android autoUpdate=false 로 바꿈 (iOS·공용 설정은 그대로)');
}
