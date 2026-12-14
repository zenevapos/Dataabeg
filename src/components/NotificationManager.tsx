'use client';

import React, { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { doc, onSnapshot } from 'firebase/firestore';
import { Bell, X, ArrowRight, CheckCircle2 } from 'lucide-react';
import { db } from '@/lib/firebase';
import { useAuth } from '@/context/AuthContext';
import {
  enableNativeNotifications,
  getNotificationPermissionStatus,
  isAndroidNativeApp,
  showNativeNotification
} from '@/lib/notifications';

const LAST_SEEN_BROADCAST_KEY = 'dataabeg_last_seen_broadcast_id';
const OPTIN_DISMISS_KEY = 'dataabeg_notif_optin_dismissed_at';

interface BroadcastPayload {
  id: string;
  title: string;
  body: string;
  url?: string;
  sentAt?: string;
}

export default function NotificationManager() {
  const pathname = usePathname();
  const router = useRouter();
  const { user } = useAuth();

  const [showOptInPill, setShowOptInPill] = useState(false);
  const [isEnabling, setIsEnabling] = useState(false);
  const [justEnabled, setJustEnabled] = useState(false);
  const [liveToast, setLiveToast] = useState<BroadcastPayload | null>(null);

  // 1. Register main PWA service worker cleanly & sync existing granted permission
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    }

    const status = getNotificationPermissionStatus();
    if (status === 'granted') {
      enableNativeNotifications({
        userId: user?.uid || '',
        userEmail: user?.email || ''
      }).catch(() => {});
      return;
    }

    // Show clean opt-in bell prompt on customer dashboard pages when permission is still 'default'
    const isCustomerPage = pathname === '/dashboard' || pathname === '/dashboard/data' || pathname === '/dashboard/wallet';
    if (isCustomerPage && status === 'default') {
      try {
        const dismissedAt = Number(localStorage.getItem(OPTIN_DISMISS_KEY) || 0);
        const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
        if (dismissedAt && Date.now() - dismissedAt < sevenDaysMs) return;
      } catch {}

      const timer = setTimeout(() => setShowOptInPill(true), 4500);
      return () => clearTimeout(timer);
    }
  }, [pathname, user?.uid, user?.email]);

  // 2. Real-time Firestore listener for Admin Push Blasts (`settings/general.latestBroadcast`)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    // Don't fire promo alerts back onto the admin console itself
    if (pathname?.startsWith('/admin-salam')) return;

    const settingsRef = doc(db, 'settings', 'general');
    const unsub = onSnapshot(
      settingsRef,
      (snap) => {
        if (!snap.exists()) return;
        const data = snap.data();
        const latest = data?.latestBroadcast as BroadcastPayload | undefined;
        if (!latest?.id || !latest?.title || !latest?.body) return;

        // Ignore broadcasts older than 24 hours so fresh signups don't get stale alerts
        if (latest.sentAt) {
          const ageMs = Date.now() - new Date(latest.sentAt).getTime();
          if (ageMs > 24 * 60 * 60 * 1000) return;
        }

        let lastSeen = '';
        try {
          lastSeen = localStorage.getItem(LAST_SEEN_BROADCAST_KEY) || '';
        } catch {}

        if (lastSeen === latest.id) return;

        try {
          localStorage.setItem(LAST_SEEN_BROADCAST_KEY, latest.id);
        } catch {}

        // Trigger real OS/Android/PWA native notification
        showNativeNotification({
          title: latest.title,
          body: latest.body,
          url: latest.url || '/dashboard/data',
          tag: latest.id
        }).then((sentNative) => {
          // Also show an in-app sleek top banner so even users who haven't enabled OS push see the deal live!
          if (!sentNative || !isAndroidNativeApp()) {
            setLiveToast(latest);
            setTimeout(() => {
              setLiveToast((prev) => (prev?.id === latest.id ? null : prev));
            }, 12000);
          }
        });
      },
      () => {
        // Silently ignore transient listener errors
      }
    );

    return () => unsub();
  }, [pathname]);

  const handleEnableClick = async () => {
    setIsEnabling(true);
    try {
      const res = await enableNativeNotifications({
        userId: user?.uid || '',
        userEmail: user?.email || ''
      });
      if (res.granted) {
        setJustEnabled(true);
        showNativeNotification({
          title: 'DataAbeg Deal Alerts Active! 🎉',
          body: 'You will now get instant alerts whenever cheap MTN Awoof & SME bundles drop.',
          url: '/dashboard/data',
          tag: 'dataabeg-welcome'
        }).catch(() => {});
        setTimeout(() => {
          setShowOptInPill(false);
          setJustEnabled(false);
        }, 2200);
      } else {
        setShowOptInPill(false);
      }
    } finally {
      setIsEnabling(false);
    }
  };

  const handleDismissOptIn = () => {
    setShowOptInPill(false);
    try {
      localStorage.setItem(OPTIN_DISMISS_KEY, String(Date.now()));
    } catch {}
  };

  return (
    <>
      {/* Live In-App Deal Alert Banner (fallback + visual reinforcement for real-time blasts) */}
      {liveToast && (
        <div className="fixed top-4 left-1/2 -translate-x-1/2 z-[60] w-[calc(100%-2rem)] max-w-md animate-in slide-in-from-top-4 fade-in duration-200">
          <div className="rounded-2xl bg-[#0f172a] text-white shadow-2xl border border-indigo-500/40 p-4 flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-400/20 text-amber-300 flex items-center justify-center shrink-0">
              <Bell className="w-4 h-4" />
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-xs font-extrabold tracking-tight text-white">{liveToast.title}</div>
              <p className="text-[11px] text-slate-300 mt-0.5 leading-snug">{liveToast.body}</p>
              <button
                type="button"
                onClick={() => {
                  const dest = liveToast.url || '/dashboard/data';
                  setLiveToast(null);
                  router.push(dest);
                }}
                className="mt-2 inline-flex items-center gap-1 text-[11px] font-bold text-amber-300 hover:text-amber-200 cursor-pointer"
              >
                <span>Open Offer</span>
                <ArrowRight className="w-3 h-3" />
              </button>
            </div>
            <button
              type="button"
              onClick={() => setLiveToast(null)}
              aria-label="Dismiss notification"
              className="text-slate-400 hover:text-white p-1 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}

      {/* Non-Intrusive Native Notification Opt-In Pill */}
      {showOptInPill && !pathname?.startsWith('/admin-salam') && (
        <div className="fixed bottom-20 left-4 z-40 max-w-xs animate-in slide-in-from-bottom-4 fade-in duration-200">
          <div className="rounded-2xl bg-white shadow-xl border border-indigo-200/90 p-3.5 flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-50 text-[#4f46e5] flex items-center justify-center shrink-0">
              {justEnabled ? <CheckCircle2 className="w-5 h-5 text-emerald-600" /> : <Bell className="w-4 h-4" />}
            </div>
            <div className="flex-1 min-w-0">
              <div className="text-xs font-extrabold text-slate-900">
                {justEnabled ? 'Alerts Enabled!' : 'Get Cheap Awoof Alerts'}
              </div>
              <p className="text-[11px] text-slate-500 mt-0.5 leading-snug">
                {justEnabled
                  ? 'You are subscribed to instant price-drop notifications.'
                  : 'Allow native phone alerts for flash deals like MTN 1GB @ ₦370.'}
              </p>
              {!justEnabled && (
                <div className="mt-2 flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isEnabling}
                    onClick={handleEnableClick}
                    className="px-3 py-1 rounded-lg bg-[#4f46e5] hover:bg-[#4338ca] text-white text-[11px] font-bold cursor-pointer disabled:opacity-60"
                  >
                    {isEnabling ? 'Enabling...' : 'Allow Alerts'}
                  </button>
                  <button
                    type="button"
                    onClick={handleDismissOptIn}
                    className="text-[11px] font-semibold text-slate-400 hover:text-slate-600 cursor-pointer"
                  >
                    Not now
                  </button>
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={handleDismissOptIn}
              aria-label="Close alert prompt"
              className="text-slate-400 hover:text-slate-600 p-0.5 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </>
  );
}
