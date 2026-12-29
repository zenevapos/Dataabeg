import { NextRequest, NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { adminPatchDoc } from '@/lib/firebaseAdmin';

function isExpoPushToken(value: string): boolean {
  return /^(ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/.test(value.trim());
}

/**
 * Registers a device's native FCM Push token and/or Expo Push Token into `push_subscriptions/`.
 * Supports Web, PWA, React Native Android, and React Native iOS seamlessly.
 * Server-side write via Firebase Admin SDK so Firestore rules stay locked down.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const rawToken = String(body.token || '').trim();
    const rawFcmToken = String(body.fcmToken || '').trim();
    const rawExpoToken = String(body.expoPushToken || '').trim();
    const platform = String(body.platform || 'web').trim().toLowerCase();
    const userId = String(body.userId || '').trim();
    const userEmail = String(body.userEmail || '').trim();
    const deviceId = String(body.deviceId || '').trim();

    const expoPushToken = rawExpoToken || (isExpoPushToken(rawToken) ? rawToken : '');
    const fcmToken = rawFcmToken || (!isExpoPushToken(rawToken) ? rawToken : '');

    if (!fcmToken && !expoPushToken && !deviceId) {
      return NextResponse.json(
        { status: false, msg: 'Either push token (FCM or Expo) or deviceId is required.' },
        { status: 400 }
      );
    }

    // Deduplicate per physical device when deviceId is provided, otherwise per token
    const keySeed = deviceId ? `device:${deviceId}` : fcmToken || expoPushToken;
    const docId = crypto
      .createHash('sha256')
      .update(keySeed)
      .digest('hex')
      .slice(0, 32);

    const nowIso = new Date().toISOString();
    const normalizedPlatform = ['web', 'pwa', 'android', 'ios'].includes(platform) ? platform : 'web';

    const ok = await adminPatchDoc('push_subscriptions', docId, {
      id: docId,
      token: fcmToken || expoPushToken || '',
      fcmToken,
      expoPushToken,
      hasFcmToken: Boolean(fcmToken),
      hasExpoToken: Boolean(expoPushToken),
      deviceId,
      platform: normalizedPlatform,
      userId,
      userEmail,
      userAgent: (req.headers.get('user-agent') || '').slice(0, 180),
      updatedAt: nowIso,
      active: true
    });

    if (!ok) {
      return NextResponse.json(
        { status: false, msg: 'Could not save notification subscription.' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      status: true,
      id: docId,
      hasFcmToken: Boolean(fcmToken),
      hasExpoToken: Boolean(expoPushToken)
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Subscription error';
    return NextResponse.json({ status: false, msg }, { status: 500 });
  }
}
