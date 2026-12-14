'use client';

import { app } from './firebase';
import { playSupportNotificationSound } from './supportChat';

declare global {
  interface Window {
    DataAbegNative?: {
      isNativeApp?: () => boolean;
      hasNotificationPermission?: () => boolean;
      requestNotificationPermission?: () => void;
      showNotification?: (title: string, body: string, targetUrl?: string) => void;
      getFcmToken?: () => string;
    };
  }
}

const DEVICE_ID_KEY = 'dataabeg_push_device_id';

function getOrCreateDeviceId(): string {
  if (typeof window === 'undefined') return '';
  try {
    let id = localStorage.getItem(DEVICE_ID_KEY);
    if (!id) {
      id = `dev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
      localStorage.setItem(DEVICE_ID_KEY, id);
    }
    return id;
  } catch {
    return `dev_${Date.now().toString(36)}`;
  }
}

export function isAndroidNativeApp(): boolean {
  if (typeof window === 'undefined') return false;
  return Boolean(window.DataAbegNative?.isNativeApp?.());
}

export function getNotificationPermissionStatus(): 'granted' | 'denied' | 'default' | 'unsupported' {
  if (typeof window === 'undefined') return 'unsupported';
  if (isAndroidNativeApp()) {
    return window.DataAbegNative?.hasNotificationPermission?.() ? 'granted' : 'default';
  }
  if (!('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

/**
 * Show a real OS-level native notification across Android Tauri App, Mobile PWA Service Worker, and Desktop Browsers.
 */
export async function showNativeNotification(params: {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const targetUrl = params.url || '/dashboard/data';

  // 1. Native Android Tauri App (uses real Android NotificationManagerCompat + Heads-Up Channel)
  if (window.DataAbegNative?.showNotification) {
    try {
      window.DataAbegNative.showNotification(params.title, params.body, targetUrl);
      return true;
    } catch (err) {
      console.warn('Android native notification bridge warning:', err);
    }
  }

  playSupportNotificationSound();

  if (!('Notification' in window) || Notification.permission !== 'granted') {
    return false;
  }

  // 2. Mobile & Desktop PWA Service Worker Notification (required by Chrome Android!)
  if ('serviceWorker' in navigator) {
    try {
      const reg = await navigator.serviceWorker.ready;
      if (reg && typeof reg.showNotification === 'function') {
        await reg.showNotification(params.title, {
          body: params.body,
          icon: '/playstore-icon-512.png',
          badge: '/playstore-icon-512.png',
          tag: params.tag || 'dataabeg-broadcast',
          data: { url: targetUrl }
        });
        return true;
      }
    } catch (err) {
      console.warn('ServiceWorker showNotification fallback:', err);
    }
  }

  // 3. Direct Desktop Browser Notification fallback
  try {
    const n = new Notification(params.title, {
      body: params.body,
      icon: '/playstore-icon-512.png',
      badge: '/playstore-icon-512.png',
      tag: params.tag || 'dataabeg-broadcast'
    });
    n.onclick = () => {
      window.focus();
      window.location.href = targetUrl;
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

/**
 * Request OS notification permission, acquire an FCM Web Push token (when VAPID key is configured)
 * or Android native token, and register the device with `/api/notifications/register`.
 */
export async function enableNativeNotifications(userInfo?: {
  userId?: string;
  userEmail?: string;
}): Promise<{ granted: boolean; hasFcmToken: boolean }> {
  if (typeof window === 'undefined') return { granted: false, hasFcmToken: false };

  const deviceId = getOrCreateDeviceId();

  // Android Native App path
  if (isAndroidNativeApp()) {
    try {
      window.DataAbegNative?.requestNotificationPermission?.();
      const nativeToken = window.DataAbegNative?.getFcmToken?.() || '';
      await fetch('/api/notifications/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token: nativeToken,
          deviceId,
          platform: 'android',
          userId: userInfo?.userId || '',
          userEmail: userInfo?.userEmail || ''
        })
      }).catch(() => {});
      return { granted: true, hasFcmToken: Boolean(nativeToken) };
    } catch {
      return { granted: false, hasFcmToken: false };
    }
  }

  // Web / PWA path
  if (!('Notification' in window)) {
    return { granted: false, hasFcmToken: false };
  }

  let perm = Notification.permission;
  if (perm === 'default') {
    try {
      perm = await Notification.requestPermission();
    } catch {
      return { granted: false, hasFcmToken: false };
    }
  }

  if (perm !== 'granted') {
    return { granted: false, hasFcmToken: false };
  }

  let fcmToken = '';
  const vapidKey = (process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY || '').trim();

  if (vapidKey && 'serviceWorker' in navigator) {
    try {
      const swReg = await navigator.serviceWorker.register('/firebase-messaging-sw.js');
      const { getMessaging, getToken, isSupported } = await import('firebase/messaging');
      const supported = await isSupported();
      if (supported) {
        const messaging = getMessaging(app);
        fcmToken = (await getToken(messaging, {
          vapidKey,
          serviceWorkerRegistration: swReg
        })) || '';
      }
    } catch (err) {
      console.warn('FCM Web Push token setup optional notice:', err);
    }
  }

  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    (window.navigator as any)?.standalone === true;

  await fetch('/api/notifications/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      token: fcmToken,
      deviceId,
      platform: isStandalone ? 'pwa' : 'web',
      userId: userInfo?.userId || '',
      userEmail: userInfo?.userEmail || ''
    })
  }).catch(() => {});

  return { granted: true, hasFcmToken: Boolean(fcmToken) };
}
