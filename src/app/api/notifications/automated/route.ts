import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminRequest } from '@/lib/adminAuth';
import {
  adminGetDoc,
  adminListCollection,
  adminPatchDoc
} from '@/lib/firebaseAdmin';
import { CURATED_DATA_PLANS } from '@/lib/constants';
import { DataPlan } from '@/lib/types';
import {
  dispatchPushBatch,
  extractTargetFromSub,
  PushTarget
} from '@/lib/pushDispatch';

function resolveLivePlansServer(
  plans: DataPlan[],
  customPrices?: Record<string, number> | null,
  customCostPrices?: Record<string, number> | null,
  customPlans?: DataPlan[] | null,
  disabledPlanIds?: string[] | null
): DataPlan[] {
  const merged: DataPlan[] = [...plans];
  const existingIds = new Set(merged.map((p) => String(p.id)));
  if (Array.isArray(customPlans)) {
    for (const cp of customPlans) {
      if (cp && cp.id && !existingIds.has(String(cp.id))) {
        merged.push(cp);
        existingIds.add(String(cp.id));
      }
    }
  }

  const disabledSet = new Set(Array.isArray(disabledPlanIds) ? disabledPlanIds.map(String) : []);
  const visible = merged.filter((p) => !disabledSet.has(String(p.id)));
  if (!customPrices && !customCostPrices) return visible;

  return visible.map((plan) => {
    const key = String(plan.id);
    const overrideSell = customPrices?.[key];
    const overrideCost = customCostPrices?.[key];
    const sellingPrice =
      typeof overrideSell === 'number' && Number.isFinite(overrideSell) && overrideSell > 0
        ? Math.round(overrideSell)
        : plan.sellingPrice;
    const costPrice =
      typeof overrideCost === 'number' && Number.isFinite(overrideCost) && overrideCost > 0
        ? Math.round(overrideCost)
        : plan.costPrice;
    return { ...plan, sellingPrice, costPrice };
  });
}

function getWatDateKey(date = new Date()): string {
  // Africa/Lagos is UTC+1 year-round (no DST)
  const watMs = date.getTime() + 60 * 60 * 1000;
  return new Date(watMs).toISOString().slice(0, 10);
}

function getWatDayOfWeek(date = new Date()): number {
  const watMs = date.getTime() + 60 * 60 * 1000;
  return new Date(watMs).getUTCDay(); // 0 = Sun, 1 = Mon ... 6 = Sat
}

function formatNaira(amount: number): string {
  return `₦${Math.round(amount).toLocaleString('en-NG')}`;
}

function isAuthorizedCron(req: NextRequest): boolean {
  const cronHeader = req.headers.get('x-vercel-cron');
  if (cronHeader && cronHeader !== '0') return true;
  const secret = process.env.CRON_SECRET;
  if (secret) {
    const auth = req.headers.get('authorization') || '';
    if (auth === `Bearer ${secret}`) return true;
  }
  return false;
}

async function runAutomatedPushEngine(options: {
  triggeredBy: string;
  force?: boolean;
  dryRun?: boolean;
}) {
  const todayKey = getWatDateKey();
  const settings = (await adminGetDoc('settings', 'general')) || {};

  // Anti-spam guard: automated cron sends at most once per WAT day unless admin forces a run
  if (!options.force && !options.dryRun && settings.lastAutoPushDate === todayKey) {
    return {
      status: true,
      skipped: true,
      reason: `Automated growth push already sent today (${todayKey}).`,
      dateKey: todayKey
    };
  }

  // Load live admin-edited data plans so every notification uses 100% accurate live pricing
  const livePlans = resolveLivePlansServer(
    CURATED_DATA_PLANS,
    settings.customPrices,
    settings.customCostPrices,
    settings.customPlans,
    settings.disabledPlanIds
  );

  const findPlan = (id: string) => livePlans.find((p) => String(p.id) === id);
  const mtn500 = findPlan('mtn-awoof-500mb') || livePlans[0];
  const mtn1gb = findPlan('mtn-awoof-1gb') || findPlan('mtn-sme-1gb') || livePlans[0];
  const mtn4gb = findPlan('mtn-awoof-4gb-2days') || findPlan('mtn-sme-5gb') || livePlans[0];
  const airtelDeal = findPlan('airtel-cg-1_5gb') || findPlan('airtel-sme-10gb') || mtn1gb;

  const p500 = formatNaira(mtn500?.sellingPrice || 250);
  const p1gb = formatNaira(mtn1gb?.sellingPrice || 420);
  const p4gb = formatNaira(mtn4gb?.sellingPrice || 1100);
  const pAirtel = formatNaira(airtelDeal?.sellingPrice || 470);

  const dow = getWatDayOfWeek();
  const dailyCampaigns: Record<number, { title: string; body: string; url: string }> = {
    0: {
      title: 'Sunday Light & TV Check 💡',
      body: `Low units or cable expiring? Pay Electricity & GOtv/DStv in 5 seconds — plus MTN 1GB @ ${p1gb}!`,
      url: '/dashboard/electricity'
    },
    1: {
      title: `Monday Data Boost ⚡ MTN 1GB @ ${p1gb}`,
      body: `Start your week connected! Grab 500MB from ${p500}, 1GB @ ${p1gb}, and Airtel ${airtelDeal?.size || '1.5GB'} @ ${pAirtel}.`,
      url: '/dashboard/data'
    },
    2: {
      title: 'Save Up To 62% On Data Today 🔥',
      body: `Why pay retail? Get instant 5-second MTN, Airtel & Glo SME bundles starting from ${p500} on DataAbeg!`,
      url: '/dashboard/data'
    },
    3: {
      title: `Midweek Awoof Drop 📶 4GB @ ${p4gb}`,
      body: `Running low? Refill instantly with MTN 1GB @ ${p1gb} or heavy 4GB Awoof @ ${p4gb} — delivered in 5 secs.`,
      url: '/dashboard/data'
    },
    4: {
      title: '2% Instant Discount On Airtime ⚡',
      body: `Never pay full price for recharge! Buy MTN, Airtel, Glo & 9mobile airtime at 2% off right now on DataAbeg.`,
      url: '/dashboard/airtime'
    },
    5: {
      title: `TGIF Weekend Data Deals 🎉 From ${p500}`,
      body: `Stock up for the weekend! MTN 1GB @ ${p1gb}, 4GB @ ${p4gb}, and fast Airtel/Glo bundles live now.`,
      url: '/dashboard/data'
    },
    6: {
      title: `Weekend Streaming Mode 🎬 4GB @ ${p4gb}`,
      body: `Stream, chat & scroll non-stop! Grab DataAbeg's cheapest weekend Awoof & SME bundles in 1 tap.`,
      url: '/dashboard/data'
    }
  };

  const broadcastCampaign = dailyCampaigns[dow] || dailyCampaigns[1];

  const [subsRaw, usersRaw, ordersRaw] = await Promise.all([
    adminListCollection('push_subscriptions', 500),
    adminListCollection('users', 500),
    adminListCollection('orders', 400)
  ]);

  const userById = new Map<string, Record<string, any>>();
  const userByEmail = new Map<string, Record<string, any>>();
  for (const u of usersRaw) {
    const id = String(u.uid || u._id || '').trim();
    const em = String(u.email || '').trim().toLowerCase();
    if (id) userById.set(id, u);
    if (em) userByEmail.set(em, u);
  }

  // Track each user's most recent successful purchase timestamp
  const lastPurchaseMs = new Map<string, number>();
  for (const o of ordersRaw) {
    const st = String(o.status || '').toUpperCase();
    if (st !== 'SUCCESS' && st !== 'SUCCESSFUL') continue;
    if (o.serviceType === 'wallet_funding') continue;
    const t = new Date(o.timestamp || o.createdAt || 0).getTime();
    if (!Number.isFinite(t) || t <= 0) continue;
    const uid = String(o.userId || '').trim();
    const em = String(o.userEmail || '').trim().toLowerCase();
    if (uid && t > (lastPurchaseMs.get(uid) || 0)) lastPurchaseMs.set(uid, t);
    if (em && t > (lastPurchaseMs.get(em) || 0)) lastPurchaseMs.set(em, t);
  }

  const nowMs = Date.now();
  const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;

  const fundedTargets: Array<{ target: PushTarget; firstName: string; balance: number }> = [];
  const winbackTargets: Array<{ target: PushTarget; firstName: string }> = [];
  const generalTargets: PushTarget[] = [];

  for (const sub of subsRaw) {
    const target = extractTargetFromSub(sub);
    if (!target) continue;

    const userDoc =
      (target.userId ? userById.get(target.userId) : undefined) ||
      (target.userEmail ? userByEmail.get(target.userEmail) : undefined);

    const balance = Number(userDoc?.walletBalance || 0);
    const fullName = String(userDoc?.fullName || userDoc?.displayName || '').trim();
    const firstName = fullName ? fullName.split(/\s+/)[0] : '';

    const lastBuy =
      (target.userId ? lastPurchaseMs.get(target.userId) : 0) ||
      (target.userEmail ? lastPurchaseMs.get(target.userEmail) : 0) ||
      0;

    // Segment 1: Users with ₦250+ idle in wallet for 24h+ -> highest conversion!
    if (balance >= 250 && (lastBuy === 0 || nowMs - lastBuy >= ONE_DAY_MS)) {
      fundedTargets.push({ target, firstName, balance });
      continue;
    }

    // Segment 2: Past buyers dormant for 3+ days -> win-back!
    if (lastBuy > 0 && nowMs - lastBuy >= THREE_DAYS_MS) {
      winbackTargets.push({ target, firstName });
      continue;
    }

    // Segment 3: All other subscribers -> daily rotating peak-time deal!
    generalTargets.push(target);
  }

  if (options.dryRun) {
    return {
      status: true,
      dryRun: true,
      dateKey: todayKey,
      campaignPreview: broadcastCampaign,
      segments: {
        fundedWalletNudge: fundedTargets.length,
        dormantWinBack: winbackTargets.length,
        dailyDealBroadcast: generalTargets.length,
        totalDevices: fundedTargets.length + winbackTargets.length + generalTargets.length
      }
    };
  }

  const runId = `auto_${todayKey}_${Date.now().toString(36)}`;
  let totalSent = 0;
  let totalFailed = 0;
  let totalPruned = 0;

  // Send Segment 1 (Personalized Funded-Wallet Nudge)
  for (let i = 0; i < fundedTargets.length; i += 10) {
    const chunk = fundedTargets.slice(i, i + 10);
    const results = await Promise.all(
      chunk.map((item) =>
        dispatchPushBatch([item.target], {
          title: item.firstName
            ? `${item.firstName}, ${formatNaira(item.balance)} is ready in your wallet 💰`
            : `${formatNaira(item.balance)} ready in your DataAbeg wallet 💰`,
          body: `Grab MTN 1GB @ ${p1gb} or 500MB @ ${p500} in 1 tap — no bank transfer needed!`,
          url: '/dashboard/data',
          tag: `${runId}-wallet`
        })
      )
    );
    for (const r of results) {
      totalSent += r.sent;
      totalFailed += r.failed;
      totalPruned += r.pruned;
    }
  }

  // Send Segment 2 (Dormant Buyer Win-Back)
  for (let i = 0; i < winbackTargets.length; i += 10) {
    const chunk = winbackTargets.slice(i, i + 10);
    const results = await Promise.all(
      chunk.map((item) =>
        dispatchPushBatch([item.target], {
          title: item.firstName
            ? `We miss you ${item.firstName}! 🔥 1GB @ ${p1gb}`
            : `Fresh Awoof Data Alert 🔥 1GB @ ${p1gb}`,
          body: `Need data today? MTN 500MB (${p500}), 1GB (${p1gb}) & Airtel ${airtelDeal?.size || '1.5GB'} (${pAirtel}) deliver in 5 secs!`,
          url: '/dashboard/data',
          tag: `${runId}-winback`
        })
      )
    );
    for (const r of results) {
      totalSent += r.sent;
      totalFailed += r.failed;
      totalPruned += r.pruned;
    }
  }

  // Send Segment 3 (Daily Rotating Peak-Time Deal Broadcast)
  if (generalTargets.length > 0) {
    const res = await dispatchPushBatch(generalTargets, {
      title: broadcastCampaign.title,
      body: broadcastCampaign.body,
      url: broadcastCampaign.url,
      tag: `${runId}-daily`
    });
    totalSent += res.sent;
    totalFailed += res.failed;
    totalPruned += res.pruned;
  }

  const nowIso = new Date().toISOString();

  await Promise.all([
    adminPatchDoc('settings', 'general', {
      lastAutoPushDate: todayKey,
      lastAutoPushAt: nowIso,
      latestBroadcast: {
        id: runId,
        title: broadcastCampaign.title,
        body: broadcastCampaign.body,
        url: broadcastCampaign.url,
        sentAt: nowIso,
        sentBy: options.triggeredBy
      }
    }),
    adminPatchDoc('broadcast_history', runId, {
      id: runId,
      title: `[AUTO] ${broadcastCampaign.title}`,
      body: broadcastCampaign.body,
      url: broadcastCampaign.url,
      sentAt: nowIso,
      sentBy: options.triggeredBy,
      totalSubscribers: fundedTargets.length + winbackTargets.length + generalTargets.length,
      fcmSent: totalSent,
      fcmFailed: totalFailed,
      prunedStale: totalPruned,
      segments: {
        fundedWalletNudge: fundedTargets.length,
        dormantWinBack: winbackTargets.length,
        dailyDealBroadcast: generalTargets.length
      }
    })
  ]);

  return {
    status: true,
    id: runId,
    dateKey: todayKey,
    campaign: broadcastCampaign,
    segments: {
      fundedWalletNudge: fundedTargets.length,
      dormantWinBack: winbackTargets.length,
      dailyDealBroadcast: generalTargets.length
    },
    delivery: {
      totalDevices: fundedTargets.length + winbackTargets.length + generalTargets.length,
      sent: totalSent,
      failed: totalFailed,
      prunedStale: totalPruned
    }
  };
}

/**
 * GET /api/notifications/automated
 * Triggered daily by Vercel Cron (9:00 AM WAT) or checked by Admin with ?dryRun=true.
 */
export async function GET(req: NextRequest) {
  const isCron = isAuthorizedCron(req);
  let actor = 'vercel-cron';

  if (!isCron) {
    const admin = await verifyAdminRequest(req);
    if (!admin.authorized) {
      return NextResponse.json(
        { status: false, msg: 'Unauthorized cron or admin request.' },
        { status: 401 }
      );
    }
    actor = admin.email || 'admin';
  }

  try {
    const dryRun = req.nextUrl.searchParams.get('dryRun') === 'true';
    const force = req.nextUrl.searchParams.get('force') === 'true';
    const result = await runAutomatedPushEngine({
      triggeredBy: actor,
      dryRun,
      force: !isCron && force
    });
    return NextResponse.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Automated push error';
    return NextResponse.json({ status: false, msg }, { status: 500 });
  }
}

/**
 * POST /api/notifications/automated
 * Admin-only manual trigger for running or dry-running the segmented growth push engine on demand.
 */
export async function POST(req: NextRequest) {
  const admin = await verifyAdminRequest(req);
  if (!admin.authorized) {
    return NextResponse.json(
      { status: false, msg: admin.error || 'Unauthorized' },
      { status: 401 }
    );
  }

  try {
    const body = await req.json().catch(() => ({}));
    const result = await runAutomatedPushEngine({
      triggeredBy: admin.email || 'admin',
      force: body.force !== false,
      dryRun: Boolean(body.dryRun)
    });
    return NextResponse.json(result);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Automated push error';
    return NextResponse.json({ status: false, msg }, { status: 500 });
  }
}
