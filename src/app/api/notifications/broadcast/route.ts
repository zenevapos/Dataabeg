import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminRequest } from '@/lib/adminAuth';
import {
  adminDeleteDoc,
  adminListCollection,
  adminPatchDoc,
  adminSendFcmMessage
} from '@/lib/firebaseAdmin';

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

    const fcmTokens = subs.filter((s) => Boolean(s.token));
    const androidCount = subs.filter((s) => s.platform === 'android').length;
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
        fcmDevices: fcmTokens.length,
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
 * Admin-only: fires a real-time native OS notification blast + FCM v1 background push to all subscribed devices.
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

    // 1. Write live broadcast payload to `settings/general` so every open Web, PWA & Android WebView
    //    immediately fires a native OS notification via Firestore real-time snapshot!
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

    // 2. Fan out background push via FCM HTTP v1 to every registered FCM token
    const subs = await adminListCollection('push_subscriptions', 500);
    const fcmSubs = subs.filter((s) => typeof s.token === 'string' && s.token.trim().length > 20);

    let fcmSent = 0;
    let fcmFailed = 0;
    let prunedStale = 0;

    // Send in parallel chunks of 20 to stay fast inside Vercel serverless timeout
    for (let i = 0; i < fcmSubs.length; i += 20) {
      const batch = fcmSubs.slice(i, i + 20);
      const results = await Promise.all(
        batch.map(async (sub) => {
          const res = await adminSendFcmMessage({
            token: sub.token.trim(),
            title,
            body: message,
            url: targetUrl,
            tag: broadcastId
          });
          if (res.ok) {
            return 'sent';
          }
          if (res.unregistered && sub._id) {
            await adminDeleteDoc('push_subscriptions', sub._id);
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

    // 3. Save blast record in `broadcast_history/`
    const record = {
      id: broadcastId,
      title,
      body: message,
      url: targetUrl,
      sentAt,
      sentBy: admin.email || 'Admin',
      totalSubscribers: subs.length,
      fcmTargets: fcmSubs.length,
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
          : `Live native broadcast pushed to all active Web, PWA & Android app users! (${subs.length} opted-in devices tracked)`,
      broadcast: record
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Broadcast failed';
    console.error('Broadcast route error:', err);
    return NextResponse.json({ status: false, msg }, { status: 500 });
  }
}
