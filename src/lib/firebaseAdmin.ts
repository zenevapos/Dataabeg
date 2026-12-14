import crypto from 'crypto';

/**
 * Zero-dependency Firebase Admin client using Node's built-in `crypto` + Firestore REST API.
 * Completely avoids `firebase-admin` / gRPC / Webpack serverless bundling crashes on Vercel
 * while having full Firebase Admin Service Account privileges (bypasses Firestore rules).
 */

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

let cachedServiceAccount: ServiceAccount | null | undefined = undefined;
let cachedAccessToken: { token: string; expiresAt: number } | null = null;

function parseServiceAccount(): ServiceAccount | null {
  if (cachedServiceAccount !== undefined) return cachedServiceAccount;

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  if (raw && raw.trim()) {
    try {
      const trimmed = raw.trim();
      const jsonStr = trimmed.startsWith('{')
        ? trimmed
        : Buffer.from(trimmed, 'base64').toString('utf8');
      const parsed = JSON.parse(jsonStr);
      if (parsed.private_key && parsed.client_email) {
        cachedServiceAccount = {
          project_id: parsed.project_id || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'dataabeg-41f9b',
          client_email: parsed.client_email,
          private_key: String(parsed.private_key).replace(/\\n/g, '\n')
        };
        return cachedServiceAccount;
      }
    } catch (err) {
      console.error('Failed to parse FIREBASE_SERVICE_ACCOUNT_KEY:', err);
    }
  }

  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY;
  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'dataabeg-41f9b';

  if (clientEmail && privateKey) {
    cachedServiceAccount = {
      project_id: projectId,
      client_email: clientEmail,
      private_key: privateKey.replace(/\\n/g, '\n')
    };
    return cachedServiceAccount;
  }

  cachedServiceAccount = null;
  return null;
}

export function isFirebaseAdminConfigured(): boolean {
  return parseServiceAccount() !== null;
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/**
 * Generates a short-lived Google OAuth2 Access Token with full Firestore Admin scope
 * using the Firebase Service Account private key.
 */
export async function getAdminAccessToken(): Promise<{ token: string; projectId: string } | null> {
  const sa = parseServiceAccount();
  if (!sa) return null;

  const now = Math.floor(Date.now() / 1000);
  if (cachedAccessToken && cachedAccessToken.expiresAt > now + 120) {
    return { token: cachedAccessToken.token, projectId: sa.project_id };
  }

  try {
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claimSet = base64UrlEncode(
      JSON.stringify({
        iss: sa.client_email,
        scope: 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/cloud-platform',
        aud: 'https://oauth2.googleapis.com/token',
        exp: now + 3600,
        iat: now
      })
    );

    const unsignedJwt = `${header}.${claimSet}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(unsignedJwt);
    const signature = base64UrlEncode(signer.sign(sa.private_key));
    const assertion = `${unsignedJwt}.${signature}`;

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(assertion)}`,
      cache: 'no-store'
    });

    const json = await res.json();
    if (!res.ok || !json.access_token) {
      console.error('Failed to obtain Google Admin access token:', json);
      return null;
    }

    cachedAccessToken = {
      token: json.access_token,
      expiresAt: now + Number(json.expires_in || 3600)
    };
    return { token: cachedAccessToken.token, projectId: sa.project_id };
  } catch (err) {
    console.error('Error signing Google Admin JWT:', err);
    return null;
  }
}

/**
 * Convert plain JS values into Firestore REST API Value objects
 */
export function toFirestoreValue(val: any): Record<string, any> {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    return Number.isInteger(val) ? { integerValue: String(val) } : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) fields[k] = toFirestoreValue(v);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

export function fromFirestoreValue(val: any): any {
  if (!val || typeof val !== 'object') return null;
  if ('stringValue' in val) return val.stringValue;
  if ('integerValue' in val) return Number(val.integerValue);
  if ('doubleValue' in val) return Number(val.doubleValue);
  if ('booleanValue' in val) return Boolean(val.booleanValue);
  if ('nullValue' in val) return null;
  if ('timestampValue' in val) return val.timestampValue;
  if ('arrayValue' in val) return (val.arrayValue?.values || []).map(fromFirestoreValue);
  if ('mapValue' in val) {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val.mapValue?.fields || {})) {
      out[k] = fromFirestoreValue(v);
    }
    return out;
  }
  return null;
}

export function fromFirestoreDoc(docJson: any): Record<string, any> | null {
  if (!docJson?.fields) return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(docJson.fields)) {
    out[k] = fromFirestoreValue(v);
  }
  return out;
}

export async function adminGetDoc(collectionPath: string, docId: string): Promise<Record<string, any> | null> {
  const auth = await getAdminAccessToken();
  if (!auth) return null;
  const url = `https://firestore.googleapis.com/v1/projects/${auth.projectId}/databases/(default)/documents/${collectionPath}/${encodeURIComponent(docId)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${auth.token}` },
    cache: 'no-store'
  });
  if (res.status === 404) return null;
  if (!res.ok) return null;
  const json = await res.json();
  return fromFirestoreDoc(json);
}

export async function adminPatchDoc(
  collectionPath: string,
  docId: string,
  data: Record<string, any>
): Promise<boolean> {
  const auth = await getAdminAccessToken();
  if (!auth) return false;

  const entries = Object.entries(data).filter(([, v]) => v !== undefined);
  const maskParams = entries
    .map(([k]) => `updateMask.fieldPaths=${encodeURIComponent(k)}`)
    .join('&');
  const fields: Record<string, any> = {};
  for (const [k, v] of entries) {
    fields[k] = toFirestoreValue(v);
  }

  const url = `https://firestore.googleapis.com/v1/projects/${auth.projectId}/databases/(default)/documents/${collectionPath}/${encodeURIComponent(docId)}?${maskParams}`;
  const res = await fetch(url, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${auth.token}`
    },
    body: JSON.stringify({ fields }),
    cache: 'no-store'
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.error(`Admin Firestore PATCH ${collectionPath}/${docId} failed (${res.status}):`, errText);
    return false;
  }
  return true;
}

/**
 * Atomically adjusts a user's `walletBalance` using Firestore REST API optimistic concurrency
 * (`currentDocument.updateTime` precondition). Prevents double-spend and double-refund race
 * conditions across parallel tabs or rapid requests.
 */
export async function adminAtomicWalletDelta(
  uid: string,
  delta: number,
  options?: { minBalanceAfter?: number; maxRetries?: number }
): Promise<{
  ok: boolean;
  previousBalance?: number;
  newBalance?: number;
  userEmail?: string;
  phoneNumber?: string;
  error?: string;
}> {
  const auth = await getAdminAccessToken();
  if (!auth) {
    return { ok: false, error: 'Server wallet service is not configured.' };
  }

  const maxRetries = options?.maxRetries ?? 5;
  const docUrl = `https://firestore.googleapis.com/v1/projects/${auth.projectId}/databases/(default)/documents/users/${encodeURIComponent(uid)}`;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const getRes = await fetch(docUrl, {
      headers: { Authorization: `Bearer ${auth.token}` },
      cache: 'no-store'
    });

    if (getRes.status === 404) {
      return { ok: false, error: 'User wallet profile not found.' };
    }
    if (!getRes.ok) {
      return { ok: false, error: `Could not read user wallet (HTTP ${getRes.status}).` };
    }

    const docJson = await getRes.json();
    const updateTime: string | undefined = docJson?.updateTime;
    const decoded = fromFirestoreDoc(docJson);
    if (!updateTime || !decoded) {
      return { ok: false, error: 'Invalid user wallet document.' };
    }

    const previousBalance = Number(decoded.walletBalance || 0);
    const newBalance = Math.round((previousBalance + delta) * 100) / 100;

    if (options?.minBalanceAfter !== undefined && newBalance < options.minBalanceAfter) {
      return {
        ok: false,
        previousBalance,
        error: `Insufficient wallet balance. You have ₦${previousBalance.toLocaleString()} but need ₦${Math.abs(delta).toLocaleString()}.`
      };
    }

    const patchUrl =
      `${docUrl}?updateMask.fieldPaths=walletBalance&updateMask.fieldPaths=updatedAt` +
      `&currentDocument.updateTime=${encodeURIComponent(updateTime)}`;

    const patchRes = await fetch(patchUrl, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${auth.token}`
      },
      body: JSON.stringify({
        fields: {
          walletBalance: toFirestoreValue(newBalance),
          updatedAt: toFirestoreValue(new Date().toISOString())
        }
      }),
      cache: 'no-store'
    });

    if (patchRes.ok) {
      return {
        ok: true,
        previousBalance,
        newBalance,
        userEmail: String(decoded.email || ''),
        phoneNumber: String(decoded.phoneNumber || '')
      };
    }

    // 400/409 FAILED_PRECONDITION means a concurrent write modified the wallet — retry with fresh balance
    if (patchRes.status === 400 || patchRes.status === 409) {
      await new Promise((r) => setTimeout(r, 40 + Math.floor(Math.random() * 60)));
      continue;
    }

    const errText = await patchRes.text().catch(() => '');
    console.error(`adminAtomicWalletDelta PATCH failed (${patchRes.status}):`, errText);
    return { ok: false, error: 'Could not update wallet balance. Please try again.' };
  }

  return { ok: false, error: 'Wallet is busy processing another transaction. Please try again in a moment.' };
}

/**
 * List documents from a Firestore root collection via Admin REST API
 */
export async function adminListCollection(
  collectionPath: string,
  pageSize = 300
): Promise<Array<Record<string, any> & { _id: string }>> {
  const auth = await getAdminAccessToken();
  if (!auth) return [];
  const url = `https://firestore.googleapis.com/v1/projects/${auth.projectId}/databases/(default)/documents/${collectionPath}?pageSize=${pageSize}`;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${auth.token}` },
      cache: 'no-store'
    });
    if (!res.ok) return [];
    const json = await res.json();
    return (json.documents || [])
      .map((docJson: any) => {
        const decoded = fromFirestoreDoc(docJson);
        if (!decoded) return null;
        return {
          ...decoded,
          _id: String(docJson.name || '').split('/').pop() || ''
        };
      })
      .filter(Boolean);
  } catch (err) {
    console.error(`Admin Firestore LIST ${collectionPath} failed:`, err);
    return [];
  }
}

/**
 * Delete a Firestore document via Admin REST API
 */
export async function adminDeleteDoc(collectionPath: string, docId: string): Promise<boolean> {
  const auth = await getAdminAccessToken();
  if (!auth) return false;
  const url = `https://firestore.googleapis.com/v1/projects/${auth.projectId}/databases/(default)/documents/${collectionPath}/${encodeURIComponent(docId)}`;
  try {
    const res = await fetch(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${auth.token}` },
      cache: 'no-store'
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Send a native push notification to a single FCM device token via Firebase Cloud Messaging HTTP v1 API.
 * Uses the existing zero-dependency Google OAuth2 Service Account token.
 */
export async function adminSendFcmMessage(params: {
  token: string;
  title: string;
  body: string;
  url?: string;
  tag?: string;
}): Promise<{ ok: boolean; unregistered?: boolean; error?: string }> {
  const auth = await getAdminAccessToken();
  if (!auth) {
    return { ok: false, error: 'Firebase Admin Service Account not configured.' };
  }

  const targetPath = params.url || '/dashboard/data';
  const fullLink = targetPath.startsWith('http')
    ? targetPath
    : `https://dataabeg.vercel.app${targetPath.startsWith('/') ? '' : '/'}${targetPath}`;

  try {
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${auth.projectId}/messages:send`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auth.token}`
        },
        body: JSON.stringify({
          message: {
            token: params.token,
            notification: {
              title: params.title,
              body: params.body
            },
            data: {
              title: params.title,
              body: params.body,
              url: targetPath,
              tag: params.tag || 'dataabeg-broadcast'
            },
            webpush: {
              headers: {
                Urgency: 'high'
              },
              notification: {
                title: params.title,
                body: params.body,
                icon: 'https://dataabeg.vercel.app/playstore-icon-512.png',
                badge: 'https://dataabeg.vercel.app/playstore-icon-512.png',
                tag: params.tag || 'dataabeg-broadcast'
              },
              fcm_options: {
                link: fullLink
              }
            },
            android: {
              priority: 'HIGH',
              notification: {
                channel_id: 'dataabeg_deals',
                sound: 'default',
                title: params.title,
                body: params.body
              }
            }
          }
        }),
        cache: 'no-store'
      }
    );

    if (res.ok) {
      return { ok: true };
    }

    const errText = await res.text().catch(() => '');
    const lower = errText.toLowerCase();
    const unregistered =
      res.status === 404 ||
      lower.includes('unregistered') ||
      lower.includes('registration-token-not-registered') ||
      lower.includes('invalid argument');

    return {
      ok: false,
      unregistered,
      error: errText.slice(0, 200) || `FCM HTTP ${res.status}`
    };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'FCM network error'
    };
  }
}
