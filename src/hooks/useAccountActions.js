// 프로필 수정·전화 인증·비밀번호 변경·계정 삭제. (App.jsx 에서 옮김 — 2026-12-19)
//   App 안에 있던 코드를 글자 그대로 옮긴 것이라 동작은 같다. App 의 값은 인자로 받고, App 이 쓰는 것만 돌려준다.
import { useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { auth, db, RecaptchaVerifier } from '../firebase/config';
import { PhoneAuthProvider, signOut, sendEmailVerification, updatePassword, reauthenticateWithCredential, EmailAuthProvider } from 'firebase/auth';
import { serverTimestamp, setDoc, getDoc, doc } from 'firebase/firestore';
import { setAccountDeletionFlag } from '../context/AuthContext';
import { getT } from '../utils/i18n';
import { authFetch } from '../utils/authFetch';
import { COUNTRY_PHONES, formatPhoneByCountry, getCountryByLang } from '../utils/phoneFormat';

export function useAccountActions({
  user, profile, updateUserProfile, setShowProfileModal, profileFormData, setProfileFormData,
  setEmailVerifSent, setPwChangeMode, pwForm, setPwForm, setPwMsg, setPhoneVerifStep,
  phoneVerifCode, setPhoneVerifCode, setPhoneVerifMsg, phoneConfirmResult, setPhoneConfirmResult,
  recaptchaContainerRef, recaptchaVerifierRef, closeProfileModal, sourceLang,
}) {
  // [수정] 프로필 수정 모달 열기
  const handleEditProfile = () => {
    // profile이 null이면 user 객체(Firebase Auth)의 정보로 폴백
    const p = profile || {};
    const savedCountry = p.phoneCountry || getCountryByLang(sourceLang);
    const savedPhone = p.phoneNumber || '';
    // Strip country dial code from stored number for display
    const dialPrefix = (COUNTRY_PHONES.find(c => c.code === savedCountry) || COUNTRY_PHONES[0]).dial;
    const localDigits = savedPhone.startsWith(dialPrefix) ? savedPhone.slice(dialPrefix.length) : savedPhone.replace(/\D/g, '');
    setProfileFormData({
      nickname: p.displayName || user?.displayName || 'Google User',
      phone: localDigits ? formatPhoneByCountry(localDigits, savedCountry) : '',
      phoneCountry: savedCountry
    });
    setEmailVerifSent(false);
    setPwChangeMode(false);
    setPwForm({ current: '', newPw: '', confirm: '' });
    setPwMsg({ type: '', text: '' });
    setPhoneVerifStep(profile?.phoneVerified ? 'verified' : 'idle');
    setPhoneVerifCode('');
    setPhoneVerifMsg({ type: '', text: '' });
    setPhoneConfirmResult(null);
    setShowProfileModal(true);
  };

  // 회원탈퇴
  const [deleteConfirmStep, setDeleteConfirmStep] = useState(0); // 0: 없음, 1: 1차확인, 2: 2차확인

  const handleDeleteAccount = () => {
    setDeleteConfirmStep(1);
  };

  const executeDeleteAccount = async () => {
    setDeleteConfirmStep(0);
    try {
      setAccountDeletionFlag(true); // onSnapshot 문서 재생성 방지
      const SERVER_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000';
      const res = await authFetch(`${SERVER_URL}/api/delete-account`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json();
      if (data.success) {
        setShowProfileModal(false);
        try { await signOut(auth); } catch { }
        window.location.reload();
      } else {
        setAccountDeletionFlag(false);
        alert(getT(sourceLang, 'auth.deleteFailed'));
      }
    } catch {
      setAccountDeletionFlag(false);
      alert(getT(sourceLang, 'auth.deleteFailed'));
    }
  };

  // [신규] 프로필 저장 (setDoc 사용으로 병합 처리됨)
  const handleSaveProfile = async (e) => {
    e.preventDefault();
    if (!profileFormData.nickname.trim()) return;
    try {
      const rawDigits = profileFormData.phone.replace(/\D/g, '');
      const dialCode = (COUNTRY_PHONES.find(c => c.code === profileFormData.phoneCountry) || COUNTRY_PHONES[0]).dial;
      await updateUserProfile({
        displayName: profileFormData.nickname,
        phoneNumber: rawDigits ? `${dialCode}${rawDigits}` : '',
        phoneCountry: profileFormData.phoneCountry,
        updatedAt: serverTimestamp()
      });
      closeProfileModal();
    } catch (e) {
      alert("Failed to update profile. Please try again.");
    }
  };

  // 전화번호 SMS 인증 발송
  const handleSendPhoneVerification = async () => {
    const rawDigits = profileFormData.phone.replace(/\D/g, '');
    if (!rawDigits) {
      setPhoneVerifMsg({ type: 'error', text: getT(sourceLang, 'auth.phoneRequired') });
      return;
    }
    const dialCode = (COUNTRY_PHONES.find(c => c.code === profileFormData.phoneCountry) || COUNTRY_PHONES[0]).dial;
    const fullPhone = `${dialCode}${rawDigits}`;

    try {
      setPhoneVerifStep('sending');
      setPhoneVerifMsg({ type: '', text: '' });

      // 중복 번호 체크 (verifiedPhones 컬렉션 — 보안 규칙 독립)
      try {
        const phoneDocRef = doc(db, 'verifiedPhones', fullPhone);
        const phoneDoc = await getDoc(phoneDocRef);
        if (phoneDoc.exists() && phoneDoc.data()?.userId !== user.uid) {
          setPhoneVerifStep('idle');
          setPhoneVerifMsg({ type: 'error', text: getT(sourceLang, 'auth.phoneDuplicate') });
          return;
        }
      } catch (dupErr) {
        console.error('[PhoneVerif] duplicate check failed:', dupErr);
        setPhoneVerifStep('idle');
        setPhoneVerifMsg({ type: 'error', text: getT(sourceLang, 'auth.phoneVerifFailed') });
        return;
      }

      // 네이티브: Capacitor Firebase Auth로 SMS 발송 (reCAPTCHA 불필요)
      // signInWithPhoneNumber은 네이티브 인증 상태 불필요 → 익명/Google 사용자 모두 동작
      // verificationId만 받아서 웹 SDK의 updatePhoneNumber으로 연결
      if (Capacitor.isNativePlatform()) {
        const { FirebaseAuthentication } = await import('@capacitor-firebase/authentication');
        // 기존 리스너 정리
        await FirebaseAuthentication.removeAllListeners();
        await new Promise((resolve, reject) => {
          let resolved = false;
          // 자동 인증 완료 (Android instant verification — 같은 기기 번호 등)
          FirebaseAuthentication.addListener('phoneVerificationCompleted', (event) => {
            if (resolved) return;
            resolved = true;
            console.log('[PhoneVerif] native auto-verified, code:', event.verificationCode);
            setPhoneConfirmResult({ type: 'auto', verificationId: event.verificationId, verificationCode: event.verificationCode });
            setPhoneVerifStep('sent');
            setPhoneVerifMsg({ type: 'success', text: getT(sourceLang, 'auth.phoneCodeSent') });
            resolve();
          });
          // SMS 발송 완료 → verificationId 수신
          FirebaseAuthentication.addListener('phoneCodeSent', (event) => {
            if (resolved) return;
            resolved = true;
            console.log('[PhoneVerif] native code sent, verificationId:', event.verificationId);
            setPhoneConfirmResult({ type: 'sms', verificationId: event.verificationId });
            setPhoneVerifStep('sent');
            setPhoneVerifMsg({ type: 'success', text: getT(sourceLang, 'auth.phoneCodeSent') });
            resolve();
          });
          // 인증 실패
          FirebaseAuthentication.addListener('phoneVerificationFailed', (event) => {
            if (resolved) return;
            resolved = true;
            console.error('[PhoneVerif] native verification failed:', event.message);
            reject(new Error(event.message));
          });
          // SMS 발송 — signInWithPhoneNumber (네이티브 로그인 상태 불필요)
          FirebaseAuthentication.signInWithPhoneNumber({ phoneNumber: fullPhone }).catch(reject);
          // 타임아웃 (60초)
          setTimeout(() => { if (!resolved) { resolved = true; reject(new Error('timeout')); } }, 60000);
        });
      } else {
        // 웹: reCAPTCHA 초기화
        if (recaptchaVerifierRef.current) {
          try { recaptchaVerifierRef.current.clear(); } catch (e) { /* ignore */ }
        }
        recaptchaVerifierRef.current = new RecaptchaVerifier(auth, recaptchaContainerRef.current, {
          size: 'invisible',
          callback: () => { /* resolved */ }
        });

        const phoneProvider = new PhoneAuthProvider(auth);
        const verificationId = await phoneProvider.verifyPhoneNumber(fullPhone, recaptchaVerifierRef.current);
        setPhoneConfirmResult(verificationId);
        setPhoneVerifStep('sent');
        setPhoneVerifMsg({ type: 'success', text: getT(sourceLang, 'auth.phoneCodeSent') });
      }
    } catch (e) {
      console.error('[PhoneVerif] error:', e);
      setPhoneVerifStep('idle');
      if (e.code === 'auth/too-many-requests') {
        setPhoneVerifMsg({ type: 'error', text: getT(sourceLang, 'auth.phoneTooMany') });
      } else if (e.code === 'auth/invalid-phone-number') {
        setPhoneVerifMsg({ type: 'error', text: getT(sourceLang, 'auth.phoneInvalid') });
      } else {
        setPhoneVerifMsg({ type: 'error', text: getT(sourceLang, 'auth.phoneVerifFailed') });
      }
    }
  };

  // SMS 인증 코드 확인
  const handleVerifyPhoneCode = async () => {
    const isAutoVerified = Capacitor.isNativePlatform() && phoneConfirmResult?.type === 'auto';
    if ((!phoneVerifCode.trim() && !isAutoVerified) || !phoneConfirmResult) return;
    try {
      setPhoneVerifStep('verifying');

      // 네이티브/웹 공통: 웹 SDK의 PhoneAuthProvider.credential + updatePhoneNumber 사용
      // 네이티브에서도 verificationId는 Firebase 서버가 발급하므로 웹 SDK와 호환됨
      const verId = Capacitor.isNativePlatform()
        ? (phoneConfirmResult.type === 'auto' ? phoneConfirmResult.verificationId : phoneConfirmResult.verificationId)
        : phoneConfirmResult;
      const code = Capacitor.isNativePlatform() && phoneConfirmResult.type === 'auto'
        ? (phoneConfirmResult.verificationCode || phoneVerifCode)
        : phoneVerifCode;

      const credential = PhoneAuthProvider.credential(verId, code);
      try {
        const { updatePhoneNumber } = await import('firebase/auth');
        await updatePhoneNumber(auth.currentUser, credential);
      } catch (phoneErr) {
        if (phoneErr.code === 'auth/invalid-verification-code' || phoneErr.code === 'auth/invalid-verification-id') {
          throw phoneErr;
        }
        // credential-already-in-use, provider-already-linked 등 → 코드는 맞았으나 연결만 실패
        console.log('[PhoneVerif] updatePhoneNumber skipped:', phoneErr.code);
      }

      // 코드 검증 성공 → Firestore에 phoneVerified 저장
      const dialCode = (COUNTRY_PHONES.find(c => c.code === profileFormData.phoneCountry) || COUNTRY_PHONES[0]).dial;
      const rawDigits = profileFormData.phone.replace(/\D/g, '');
      const fullPhoneNum = `${dialCode}${rawDigits}`;
      await updateUserProfile({
        phoneNumber: fullPhoneNum,
        phoneCountry: profileFormData.phoneCountry,
        phoneVerified: true,
        updatedAt: serverTimestamp()
      });
      // verifiedPhones 컬렉션에 중복 체크용 문서 생성
      await setDoc(doc(db, 'verifiedPhones', fullPhoneNum), {
        userId: user.uid,
        verifiedAt: serverTimestamp()
      });
      setPhoneVerifStep('verified');
      setPhoneVerifMsg({ type: 'success', text: getT(sourceLang, 'auth.phoneVerified') });
    } catch (e) {
      console.error('[PhoneVerif] code error:', e.code, e.message);
      setPhoneVerifStep('sent');
      setPhoneVerifMsg({ type: 'error', text: getT(sourceLang, 'auth.phoneCodeWrong') });
    }
  };

  // 이메일 인증 메일 발송
  const handleSendEmailVerification = async () => {
    try {
      await sendEmailVerification(auth.currentUser);
      setEmailVerifSent(true);
    } catch (e) {
      if (e.code === 'auth/too-many-requests') {
        alert(getT(sourceLang, 'auth.verifTooMany'));
      } else {
        alert(getT(sourceLang, 'auth.verifFailed'));
      }
    }
  };

  // 비밀번호 변경
  const handleChangePassword = async () => {
    setPwMsg({ type: '', text: '' });
    if (pwForm.newPw.length < 6) {
      setPwMsg({ type: 'error', text: getT(sourceLang, 'auth.pwMinLength') });
      return;
    }
    if (pwForm.newPw !== pwForm.confirm) {
      setPwMsg({ type: 'error', text: getT(sourceLang, 'auth.pwMismatch') });
      return;
    }
    try {
      const credential = EmailAuthProvider.credential(user.email, pwForm.current);
      await reauthenticateWithCredential(auth.currentUser, credential);
      await updatePassword(auth.currentUser, pwForm.newPw);
      setPwMsg({ type: 'success', text: getT(sourceLang, 'auth.pwChanged') });
      setPwForm({ current: '', newPw: '', confirm: '' });
      setTimeout(() => setPwChangeMode(false), 1500);
    } catch (e) {
      if (e.code === 'auth/wrong-password' || e.code === 'auth/invalid-credential') {
        setPwMsg({ type: 'error', text: getT(sourceLang, 'auth.pwWrongCurrent') });
      } else {
        setPwMsg({ type: 'error', text: `${getT(sourceLang, 'auth.pwChangeFail')}: ${e.code}` });
      }
    }
  };

  return {
    handleEditProfile, deleteConfirmStep, setDeleteConfirmStep, handleDeleteAccount,
    executeDeleteAccount, handleSaveProfile, handleSendPhoneVerification, handleVerifyPhoneCode,
    handleChangePassword,
  };
}
