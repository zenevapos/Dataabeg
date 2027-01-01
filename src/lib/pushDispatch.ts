import {
  adminDeleteDoc,
  adminListCollection,
  adminSendFcmMessage
} from './firebaseAdmin';

export function isExpoPushToken(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/.test(value.trim())
  );
}

export interface PushTarget {
  subId?: string;
  fcmToken?: string;
  expoPushToken?: string;
  userId?: string;
  userEmail?: string;
  platform?: string;
}

export interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag: string;
}

export function extractTargetFromSub(sub: Record<string, any>): PushTarget | null {
  const rawToken = typeof sub.token === 'string' ? sub.token.trim() : '';
  const rawFcm = typeof sub.fcmToken === 'string' ? sub.fcmToken.trim() : '';
  const rawExpo = typeof sub.expoPushToken === 'string' ? sub.expoPushToken.trim() : '';

  const fcmToken =
    rawFcm.length > 20
      ? rawFcm
      : rawToken.length > 20 && !isExpoPushToken(rawToken)
        ? rawToken
        : '';

  const expoPushToken = isExpoPushToken(rawExpo)
    ? rawExpo
    : isExpoPushToken(rawToken)
      ? rawToken
      : '';

  if (!fcmToken && !expoPushToken) return null;

  return {
    subId: sub._id || sub.id,
    fcmToken: fcmToken || undefined,
    expoPushToken: expoPushToken || undefined,
    userId: typeof sub.userId === 'string' ? sub.userId.trim() : '',
    userEmail: typeof sub.userEmail === 'string' ? sub.userEmail.trim().toLowerCase() : '',
    platform: typeof sub.platform === 'string' ? sub.platform : 'web'
  };
}

export async function dispatchPushBatch(
  targets: PushTarget[],
  payload: PushPayload
): Promise<{ sent: number; failed: number; pruned: number }> {
  const fcmList = targets.filter((t) => Boolean(t.fcmToken));
  const expoOnlyList = targets.filter((t) => !t.fcmToken && Boolean(t.expoPushToken));

  let sent = 0;
  let failed = 0;
  let pruned = 0;

  // 1. Native FCM HTTP v1 pushes (Android APK + Web/PWA)
  for (let i = 0; i < fcmList.length; i += 20) {
    const chunk = fcmList.slice(i, i + 20);
    const results = await Promise.all(
      chunk.map(async (item) => {
        const res = await adminSendFcmMessage({
          token: item.fcmToken!,
          title: payload.title,
          body: payload.body,
          url: payload.url,
          tag: payload.tag
        });
        if (res.ok) return 'sent';
        if (res.unregistered && item.subId) {
          await adminDeleteDoc('push_subscriptions', item.subId);
          return 'pruned';
        }
        return 'failed';
      })
    );
    for (const r of results) {
      if (r === 'sent') sent++;
      else if (r === 'pruned') {
        failed++;
        pruned++;
      } else {
        failed++;
      }
    }
  }

  // 2. Expo Push API for devices with only an ExponentPushToken
  for (let i = 0; i < expoOnlyList.length; i += 90) {
    const chunk = expoOnlyList.slice(i, i + 90);
    try {
      const res = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Accept-Encoding': 'gzip, deflate',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(
          chunk.map((item) => ({
            to: item.expoPushToken!,
            title: payload.title,
            body: payload.body,
            sound: 'default',
            priority: 'high',
            channelId: 'dataabeg_deals',
            data: {
              title: payload.title,
              body: payload.body,
              url: payload.url,
              tag: payload.tag
            }
          }))
        ),
        cache: 'no-store'
      });

      if (!res.ok) {
        failed += chunk.length;
        continue;
      }

      const json = await res.json();
      const tickets: any[] = Array.isArray(json?.data) ? json.data : [];
      for (let idx = 0; idx < chunk.length; idx++) {
        const ticket = tickets[idx];
        if (ticket?.status === 'ok') {
          sent++;
        } else {
          failed++;
          if (ticket?.details?.error === 'DeviceNotRegistered' && chunk[idx].subId) {
            await adminDeleteDoc('push_subscriptions', chunk[idx].subId!);
            pruned++;
          }
        }
      }
    } catch {
      failed += chunk.length;
    }
  }

  return { sent, failed, pruned };
}

/**
 * Sends an instant native push notification to all registered devices for a specific user
 * (used for wallet credits, instant delivery receipts, and personalized nudges).
 */
export async function sendPushToUser(params: {
  uid?: string;
  email?: string;
  title: string;
  body: string;
  url?: string;
  tag?: string;
}): Promise<number> {
  try {
    const uid = String(params.uid || '').trim();
    const email = String(params.email || '').trim().toLowerCase();
    if (!uid && !email) return 0;

    const subs = await adminListCollection('push_subscriptions', 500);
    const matching: PushTarget[] = [];

    for (const sub of subs) {
      const target = extractTargetFromSub(sub);
      if (!target) continue;
      if (
        (uid && target.userId === uid) ||
        (email && target.userEmail === email)
      ) {
        matching.push(target);
      }
    }

    if (matching.length === 0) return 0;

    const res = await dispatchPushBatch(matching, {
      title: params.title,
      body: params.body,
      url: params.url || '/dashboard/data',
      tag: params.tag || `user-${Date.now()}`
    });
    return res.sent;
  } catch (err) {
    console.warn('sendPushToUser non-blocking warning:', err);
    return 0;
  }
}
