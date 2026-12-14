import { NextRequest, NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { adminPatchDoc } from '@/lib/firebaseAdmin';

/**
 * Registers a device's FCM Push token (or native notification opt-in) into `push_subscriptions/`.
 * Server-side write via Firebase Admin SDK so Firestore rules stay locked down.
 */
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const token = String(body.token || '').trim();
    const platform = String(body.platform || 'web').trim().toLowerCase();
    const userId = String(body.userId || '').trim();
    const userEmail = String(body.userEmail || '').trim();
    const deviceId = String(body.deviceId || '').trim();

    if (!token && !deviceId) {
      return NextResponse.json(
        { status: false, msg: 'Either push token or deviceId is required.' },
        { status: 400 }
      );
    }

    const docId = crypto
      .createHash('sha256')
      .update(token || `optin:${deviceId}`)
      .digest('hex')
      .slice(0, 32);

    const nowIso = new Date().toISOString();
    const ok = await adminPatchDoc('push_subscriptions', docId, {
      id: docId,
      token: token || '',
      hasFcmToken: Boolean(token),
      platform: ['web', 'pwa', 'android'].includes(platform) ? platform : 'web',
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
      hasFcmToken: Boolean(token)
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Subscription error';
    return NextResponse.json({ status: false, msg }, { status: 500 });
  }
}
