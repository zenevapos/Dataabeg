import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminRequest } from '@/lib/adminAuth';
import { adminGetDoc, adminPatchDoc, isFirebaseAdminConfigured } from '@/lib/firebaseAdmin';
import { CURATED_DATA_PLANS } from '@/lib/constants';

export const runtime = 'nodejs';

const VALID_PLANS_BY_ID = new Map(CURATED_DATA_PLANS.map((p) => [p.id, p]));

/**
 * Strictly Admin-Only Data Plan Price Editor API.
 * - Requires a valid Firebase Auth ID token belonging to an authorized DataAbeg admin email.
 * - Validates every plan ID & price server-side against CURATED_DATA_PLANS.
 * - Persists custom selling prices (and optional API cost prices) to Firestore `settings/general`.
 */
export async function POST(req: NextRequest) {
  try {
    const auth = await verifyAdminRequest(req);
    if (!auth.authorized || !auth.email) {
      return NextResponse.json(
        { status: false, msg: auth.error || 'Only authorized DataAbeg admins can edit data plan prices.' },
        { status: 401 }
      );
    }

    if (!isFirebaseAdminConfigured()) {
      return NextResponse.json(
        { status: false, msg: 'Server Firebase Admin credentials are not configured.' },
        { status: 500 }
      );
    }

    const body = await req.json();
    const mode: 'merge' | 'reset_all' = body.mode === 'reset_all' ? 'reset_all' : 'merge';

    const existingSettings = (await adminGetDoc('settings', 'general')) || {};
    let nextCustomPrices: Record<string, number> =
      mode === 'reset_all'
        ? {}
        : { ...(existingSettings.customPrices || {}) };
    let nextCustomCostPrices: Record<string, number> =
      mode === 'reset_all'
        ? {}
        : { ...(existingSettings.customCostPrices || {}) };

    if (mode === 'merge') {
      const incomingSelling = body.customPrices && typeof body.customPrices === 'object' ? body.customPrices : {};
      const incomingCost = body.customCostPrices && typeof body.customCostPrices === 'object' ? body.customCostPrices : {};

      for (const [planId, rawVal] of Object.entries(incomingSelling)) {
        const basePlan = VALID_PLANS_BY_ID.get(planId);
        if (!basePlan) continue;

        if (rawVal === null || rawVal === '' || rawVal === undefined) {
          delete nextCustomPrices[planId];
          continue;
        }

        const num = Math.round(Number(rawVal));
        if (!Number.isFinite(num) || num < 50 || num > 500000) {
          return NextResponse.json(
            { status: false, msg: `Invalid selling price for ${basePlan.name}. Must be between ₦50 and ₦500,000.` },
            { status: 400 }
          );
        }

        if (num === basePlan.sellingPrice) {
          delete nextCustomPrices[planId];
        } else {
          nextCustomPrices[planId] = num;
        }
      }

      for (const [planId, rawVal] of Object.entries(incomingCost)) {
        const basePlan = VALID_PLANS_BY_ID.get(planId);
        if (!basePlan) continue;

        if (rawVal === null || rawVal === '' || rawVal === undefined) {
          delete nextCustomCostPrices[planId];
          continue;
        }

        const num = Math.round(Number(rawVal));
        if (!Number.isFinite(num) || num < 10 || num > 500000) {
          return NextResponse.json(
            { status: false, msg: `Invalid API cost for ${basePlan.name}. Must be between ₦10 and ₦500,000.` },
            { status: 400 }
          );
        }

        if (num === basePlan.costPrice) {
          delete nextCustomCostPrices[planId];
        } else {
          nextCustomCostPrices[planId] = num;
        }
      }
    }

    const updatedAt = new Date().toISOString();
    await adminPatchDoc('settings', 'general', {
      customPrices: nextCustomPrices,
      customCostPrices: nextCustomCostPrices,
      pricesUpdatedBy: auth.email,
      pricesUpdatedAt: updatedAt
    });

    return NextResponse.json({
      status: true,
      msg:
        mode === 'reset_all'
          ? 'All data plan prices reset to default catalog rates.'
          : 'Data plan prices saved and published live!',
      customPrices: nextCustomPrices,
      customCostPrices: nextCustomCostPrices,
      pricesUpdatedBy: auth.email,
      pricesUpdatedAt: updatedAt
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to update plan prices.';
    console.error('Admin plan-prices update error:', err);
    return NextResponse.json({ status: false, msg }, { status: 500 });
  }
}
