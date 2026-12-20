// 앱 버전·OTA 번들 버전·스토어 업데이트 안내. (App.jsx 에서 옮김 — 2026-12-19)
//   App 안에 있던 코드를 글자 그대로 옮긴 것이라 동작은 같다. App 에서 받는 값은 없고, App 이 쓰는 것만 돌려준다.
/* global __CAPGO_CHANNEL__ */
import { useState, useEffect } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import { db } from '../firebase/config';
import { getDoc, doc } from 'firebase/firestore';

export function useAppVersion() {
  // ── 앱 버전 / Capgo 번들 버전 / 업데이트 상태 ──
  const [appVersion, setAppVersion] = useState('');      // 네이티브 versionName
  const [bundleVersion, setBundleVersion] = useState(''); // Capgo OTA 버전 (있을 때만)
  const [updateStatus, setUpdateStatus] = useState('');
  const [showNativeUpdate, setShowNativeUpdate] = useState(false); // Play Store 업데이트 팝업

  // 버전 비교: "1.1.0" < "1.1.5" → true
  const isVersionOlder = (current, required) => {
    const c = current.split('.').map(Number);
    const r = required.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if ((c[i] || 0) < (r[i] || 0)) return true;
      if ((c[i] || 0) > (r[i] || 0)) return false;
    }
    return false;
  };

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    // 네이티브 앱 버전 (build.gradle versionName) + Firestore에서 최신 버전 조회
    CapacitorApp.getInfo().then(async (info) => {
      setAppVersion(info.version);
      // Firestore config/app 문서에서 플랫폼별 최신 네이티브 버전 조회
      try {
        const configDoc = await getDoc(doc(db, 'config', 'app'));
        const configData = configDoc.data() || {};
        const platform = Capacitor.getPlatform(); // 'ios' | 'android'
        // 플랫폼별 전용 필드만 사용 — 공통 폴백 제거 (iOS/Android 버전 체계가 다름)
        const latestVersion = platform === 'ios'
          ? configData.latestIOSVersion
          : (configData.latestAndroidVersion || configData.latestNativeVersion);
        if (latestVersion && info.version && isVersionOlder(info.version, latestVersion)) {
          // 지역 배포 지연으로 스토어에서 못 받고 돌아온 사용자가 같은 세션에서 무한 반복 노출되는 문제 차단
          let dismissed = false;
          try { dismissed = sessionStorage.getItem('nativeUpdateDismissed') === '1'; } catch (e) {}
          if (!dismissed) setShowNativeUpdate(true);
        }
      } catch (e) {
        console.log('[UpdateCheck] config fetch failed:', e);
      }
    }).catch(() => { });
    // Capgo OTA 번들 정보 — iOS/Android 공통 (2026-05-07 iOS 재활성화 이후)
    // 표시용으로만 조회. 실제 다운로드/적용은 main.jsx (iOS=autoUpdate, Android=manual).
    CapacitorUpdater.current().then(info => {
      const v = info?.bundle?.version;
      if (v && v !== 'builtin') setBundleVersion(v);
    }).catch(() => { });
    // 이벤트 리스너 — 양 플랫폼 동일
    CapacitorUpdater.addListener('updateAvailable', (res) => {
      setUpdateStatus(`⬇️ 다운로드 중... v${res.bundle.version}`);
    });
    CapacitorUpdater.addListener('downloadComplete', (res) => {
      setUpdateStatus(`✅ 완료 v${res.bundle.version} — 재시작 시 적용`);
    });
    CapacitorUpdater.addListener('downloadFailed', (res) => {
      setUpdateStatus(`❌ 실패: ${JSON.stringify(res)}`);
    });
    CapacitorUpdater.addListener('noNeedUpdate', () => {
      setUpdateStatus('');
    });
    // 채널 등록 (빌드 타임에 결정: staging or production)
    CapacitorUpdater.setChannel({ channel: __CAPGO_CHANNEL__ }).catch(() => { });
  }, []);

  return {
    appVersion, bundleVersion, updateStatus, showNativeUpdate, setShowNativeUpdate,
  };
}
