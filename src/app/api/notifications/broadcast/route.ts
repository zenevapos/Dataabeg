import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminRequest } from '@/lib/adminAuth';
import {
  adminDeleteDoc,
  adminListCollection,
  adminPatchDoc,
  adminSendFcmMessage
} from '@/lib/firebaseAdmin';

function isExpoPushToken(value: unknown): boolean {
  return typeof value === 'string' && /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/.test(value.trim());
}

/**
 * Send a batch of Expo Push notifications (works for React Native / Expo Android & iOS apps).
 */
async function sendExpoPushBatch(
  items: Array<{ subId?: string; token: string }>,
  payload: { title: string; body: string; url: string; tag: string }
): Promise<{ sent: number; failed: number; pruned: number }> {
  if (items.length === 0) return { sent: 0, failed: 0, pruned: 0 };

  let sent = 0;
  let failed = 0;
  let pruned = 0;

  for (let i = 0; i < items.length; i += 90) {
    const chunk = items.slice(i, i + 90);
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
            to: item.token.trim(),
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
          const errCode = ticket?.details?.error;
          if (errCode === 'DeviceNotRegistered' && chunk[idx].subId) {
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
 * GET /api/notifications/broadcast
 * Admin-only: returns subscriber stats and recent push notification blasts.
 */
export async function GET(req: NextRequest) {
  const admin = await verifyAdminRequest(req);
  if (!admin.authorized) {
    return NextResponse.json({ status: false, msg: admin.error || 'Unauthorized' }, { status: 401 });
  }

  try {
    const [subs, history] = await Promise.all([
      adminListCollection('push_subscriptions', 500),
      adminListCollection('broadcast_history', 30)
    ]);

    const pushCapable = subs.filter(
      (s) => Boolean(s.fcmToken) || Boolean(s.expoPushToken) || Boolean(s.token)
    );
    const androidCount = subs.filter((s) => s.platform === 'android' || s.platform === 'ios').length;
    const webPwaCount = subs.length - androidCount;

    const sortedHistory = [...history].sort((a, b) => {
      const ta = new Date(a.sentAt || 0).getTime();
      const tb = new Date(b.sentAt || 0).getTime();
      return tb - ta;
    });

    return NextResponse.json({
      status: true,
      stats: {
        totalSubscribers: subs.length,
        fcmDevices: pushCapable.length,
        androidDevices: androidCount,
        webPwaDevices: webPwaCount
      },
      history: sortedHistory.slice(0, 15)
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { status: false, msg: err instanceof Error ? err.message : 'Failed to load broadcast stats' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/notifications/broadcast
 * Admin-only: fires a real-time native OS notification blast + FCM HTTP v1 + Expo Push background delivery
 * to all subscribed Web, PWA, React Native Android, and iOS devices.
 */
export async function POST(req: NextRequest) {
  const admin = await verifyAdminRequest(req);
  if (!admin.authorized) {
    return NextResponse.json({ status: false, msg: admin.error || 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await req.json();
    const title = String(body.title || '').trim();
    const message = String(body.body || '').trim();
    const targetUrl = String(body.url || '/dashboard/data').trim() || '/dashboard/data';
    const updateBanner = body.updateSiteBanner !== false;

    if (!title || !message) {
      return NextResponse.json(
        { status: false, msg: 'Notification title and message body are required.' },
        { status: 400 }
      );
    }

    const broadcastId = `BLAST-${Date.now().toString(36).toUpperCase()}`;
    const sentAt = new Date().toISOString();

    // 1. Write live broadcast payload to `settings/general` so every open Web, PWA & React Native app
    //    immediately fires a local native OS notification via Firestore real-time snapshot!
    const settingsPatch: Record<string, any> = {
      latestBroadcast: {
        id: broadcastId,
        title,
        body: message,
        url: targetUrl,
        sentAt,
        sentBy: admin.email || 'Admin'
      },
      updatedAt: sentAt
    };

    if (updateBanner) {
      settingsPatch.broadcastNotice = `${title} — ${message}`;
      settingsPatch.broadcastActive = true;
    }

    const updatedSettings = await adminPatchDoc('settings', 'general', settingsPatch);
    if (!updatedSettings) {
      return NextResponse.json(
        { status: false, msg: 'Failed to publish live broadcast to Firestore.' },
        { status: 500 }
      );
    }

    // 2. Partition subscribers cleanly so each physical device receives exactly ONE background push
    //    (prefer direct native FCM HTTP v1 when fcmToken exists, otherwise use Expo Push API)
    const subs = await adminListCollection('push_subscriptions', 500);
    const fcmTargets: Array<{ subId?: string; token: string }> = [];
    const expoTargets: Array<{ subId?: string; token: string }> = [];

    for (const sub of subs) {
      const rawToken = typeof sub.token === 'string' ? sub.token.trim() : '';
      const rawFcm = typeof sub.fcmToken === 'string' ? sub.fcmToken.trim() : '';
      const rawExpo = typeof sub.expoPushToken === 'string' ? sub.expoPushToken.trim() : '';

      const fcm =
        rawFcm.length > 20
          ? rawFcm
          : rawToken.length > 20 && !isExpoPushToken(rawToken)
            ? rawToken
            : '';

      const expo = isExpoPushToken(rawExpo)
        ? rawExpo
        : isExpoPushToken(rawToken)
          ? rawToken
          : '';

      if (fcm) {
        fcmTargets.push({ subId: sub._id, token: fcm });
      } else if (expo) {
        expoTargets.push({ subId: sub._id, token: expo });
      }
    }

    let fcmSent = 0;
    let fcmFailed = 0;
    let prunedStale = 0;

    // 2a. Send native FCM HTTP v1 pushes in parallel chunks of 20
    for (let i = 0; i < fcmTargets.length; i += 20) {
      const batch = fcmTargets.slice(i, i + 20);
      const results = await Promise.all(
        batch.map(async (item) => {
          const res = await adminSendFcmMessage({
            token: item.token,
            title,
            body: message,
            url: targetUrl,
            tag: broadcastId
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
        if (r === 'sent') fcmSent++;
        else if (r === 'pruned') {
          fcmFailed++;
          prunedStale++;
        } else {
          fcmFailed++;
        }
      }
    }

    // 2b. Send Expo Push API notifications for Expo-only subscribers
    const expoRes = await sendExpoPushBatch(expoTargets, {
      title,
      body: message,
      url: targetUrl,
      tag: broadcastId
    });
    fcmSent += expoRes.sent;
    fcmFailed += expoRes.failed;
    prunedStale += expoRes.pruned;

    // 3. Save blast record in `broadcast_history/`
    const record = {
      id: broadcastId,
      title,
      body: message,
      url: targetUrl,
      sentAt,
      sentBy: admin.email || 'Admin',
      totalSubscribers: subs.length,
      fcmTargets: fcmTargets.length + expoTargets.length,
      fcmSent,
      fcmFailed,
      prunedStale
    };
    await adminPatchDoc('broadcast_history', broadcastId, record);

    return NextResponse.json({
      status: true,
      msg:
        fcmSent > 0
          ? `Native push blast delivered to ${fcmSent} background devices + live broadcast pushed to all active users!`
          : `Live native broadcast pushed to all active Web, PWA & Mobile app users! (${subs.length} opted-in devices tracked)`,
      broadcast: record
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Broadcast failed';
    console.error('Broadcast route error:', err);
    return NextResponse.json({ status: false, msg }, { status: 500 });
  }
}
