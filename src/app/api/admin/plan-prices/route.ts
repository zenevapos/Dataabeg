import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminRequest } from '@/lib/adminAuth';
import { adminGetDoc, adminPatchDoc, isFirebaseAdminConfigured } from '@/lib/firebaseAdmin';
import { CURATED_DATA_PLANS } from '@/lib/constants';
import { DataPlan, PlanCategory } from '@/lib/types';

export const runtime = 'nodejs';

const VALID_CURATED_BY_ID = new Map(CURATED_DATA_PLANS.map((p) => [String(p.id), p]));

function parseSizeInMB(sizeStr: string): number {
  const s = String(sizeStr || '').toUpperCase().replace(/\s+/g, '');
  const tb = s.match(/([\d.]+)TB/);
  if (tb) return Math.round(parseFloat(tb[1]) * 1024 * 1024);
  const gb = s.match(/([\d.]+)GB/);
  if (gb) return Math.round(parseFloat(gb[1]) * 1024);
  const mb = s.match(/([\d.]+)MB/);
  if (mb) return Math.round(parseFloat(mb[1]));
  return 1024;
}

function mapCategory(rawType: string): PlanCategory {
  const t = String(rawType || '').toUpperCase();
  if (t.includes('CORPORATE')) return 'CORPORATE_GIFTING';
  if (t.includes('AWOOF') || t.includes('SPECIAL') || t.includes('TALKMORE')) return 'SPECIAL';
  if (t.includes('GIFT')) return 'GIFTING';
  return 'SME';
}

/**
 * Strictly Admin-Only Data Plan Catalog & Price Manager API.
 * - Requires a valid Firebase Auth ID token belonging to an authorized DataAbeg admin email.
 * - Supports:
 *   - mode: 'merge' — update customPrices & customCostPrices for built-in or custom plans
 *   - mode: 'add_plan' — import any live GladTidings plan into DataAbeg's catalog
 *   - mode: 'delete_plan' — remove an imported custom plan
 *   - mode: 'toggle_plan' — hide/show any plan on customer storefront & checkout
 *   - mode: 'reset_all' — reset custom price overrides back to catalog defaults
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
    const mode: 'merge' | 'reset_all' | 'add_plan' | 'delete_plan' | 'toggle_plan' =
      ['merge', 'reset_all', 'add_plan', 'delete_plan', 'toggle_plan'].includes(body.mode)
        ? body.mode
        : 'merge';

    const existingSettings = (await adminGetDoc('settings', 'general')) || {};
    let nextCustomPrices: Record<string, number> = { ...(existingSettings.customPrices || {}) };
    let nextCustomCostPrices: Record<string, number> = { ...(existingSettings.customCostPrices || {}) };
    let nextCustomPlans: DataPlan[] = Array.isArray(existingSettings.customPlans)
      ? [...existingSettings.customPlans]
      : [];
    let nextDisabledPlanIds: string[] = Array.isArray(existingSettings.disabledPlanIds)
      ? existingSettings.disabledPlanIds.map(String)
      : [];

    const validPlansById = new Map<string, DataPlan>(VALID_CURATED_BY_ID);
    nextCustomPlans.forEach((p) => validPlansById.set(String(p.id), p));

    let msg = 'Data plan prices saved and published live!';

    if (mode === 'reset_all') {
      nextCustomPrices = {};
      nextCustomCostPrices = {};
      msg = 'All data plan price overrides reset to default catalog rates.';
    } else if (mode === 'add_plan') {
      const p = body.plan || {};
      const planId = Number(p.planId);
      const networkId = Number(p.networkId);
      const networkName = String(p.networkName || '').toUpperCase() as DataPlan['networkName'];
      const costPrice = Math.round(Number(p.costPrice));
      const sellingPrice = Math.round(Number(p.sellingPrice));
      const size = String(p.size || '').trim();
      const validity = String(p.validity || '30 Days').trim();
      const planType = String(p.planType || 'SME').trim();

      if (!planId || ![1, 2, 3, 6].includes(networkId) || !['MTN', 'AIRTEL', 'GLO', '9MOBILE'].includes(networkName)) {
        return NextResponse.json(
          { status: false, msg: 'Valid GladTidings Plan ID and Network are required.' },
          { status: 400 }
        );
      }
      if (!Number.isFinite(costPrice) || costPrice < 10 || !Number.isFinite(sellingPrice) || sellingPrice < 50 || sellingPrice > 500000) {
        return NextResponse.json(
          { status: false, msg: 'Valid API cost (≥ ₦10) and selling price (₦50 – ₦500,000) are required.' },
          { status: 400 }
        );
      }

      // Check if this GladTidings planId already exists in curated or custom plans
      const duplicateCurated = CURATED_DATA_PLANS.find(
        (c) => Number(c.planId) === planId && Number(c.networkId) === networkId
      );
      if (duplicateCurated) {
        // Update its prices and make sure it is enabled
        nextCustomPrices[String(duplicateCurated.id)] = sellingPrice;
        nextCustomCostPrices[String(duplicateCurated.id)] = costPrice;
        nextDisabledPlanIds = nextDisabledPlanIds.filter((id) => id !== String(duplicateCurated.id));
        msg = `${duplicateCurated.name} (Plan ID ${planId}) is already in your catalog — updated its live price to ₦${sellingPrice.toLocaleString()}!`;
      } else {
        const customId = `custom-${networkName.toLowerCase()}-${planId}`;
        const name = String(p.name || `${networkName} ${size} ${planType}`).trim();
        const retailPrice = Math.max(Math.round(sellingPrice * 1.35), sellingPrice + 100);
        const category = mapCategory(planType);
        const newPlan: DataPlan = {
          id: customId,
          planId,
          networkId,
          networkName,
          name,
          category,
          categoryLabel: String(p.categoryLabel || `⚡ ${planType}`).trim(),
          size: size || name,
          sizeInMB: parseSizeInMB(size),
          validity,
          costPrice,
          sellingPrice,
          retailPrice,
          isPopular: Boolean(p.isPopular),
          savingsPercentage: Math.max(0, Math.round(((retailPrice - sellingPrice) / retailPrice) * 100))
        };

        nextCustomPlans = nextCustomPlans.filter((existing) => String(existing.id) !== customId);
        nextCustomPlans.push(newPlan);
        nextDisabledPlanIds = nextDisabledPlanIds.filter((id) => id !== customId);
        delete nextCustomPrices[customId];
        delete nextCustomCostPrices[customId];
        msg = `Imported ${name} (Plan ID ${planId}) at ₦${sellingPrice.toLocaleString()} — now live on DataAbeg!`;
      }
    } else if (mode === 'delete_plan') {
      const targetId = String(body.planId || '').trim();
      if (!targetId || VALID_CURATED_BY_ID.has(targetId)) {
        return NextResponse.json(
          { status: false, msg: 'Built-in plans cannot be deleted (use Hide instead). Only custom imported plans can be removed.' },
          { status: 400 }
        );
      }
      nextCustomPlans = nextCustomPlans.filter((p) => String(p.id) !== targetId);
      delete nextCustomPrices[targetId];
      delete nextCustomCostPrices[targetId];
      nextDisabledPlanIds = nextDisabledPlanIds.filter((id) => id !== targetId);
      msg = 'Custom plan removed from DataAbeg catalog.';
    } else if (mode === 'toggle_plan') {
      const targetId = String(body.planId || '').trim();
      if (!targetId || !validPlansById.has(targetId)) {
        return NextResponse.json({ status: false, msg: 'Plan not found.' }, { status: 404 });
      }
      const shouldDisable = Boolean(body.disabled);
      if (shouldDisable) {
        if (!nextDisabledPlanIds.includes(targetId)) nextDisabledPlanIds.push(targetId);
        msg = 'Plan hidden from customer storefront.';
      } else {
        nextDisabledPlanIds = nextDisabledPlanIds.filter((id) => id !== targetId);
        msg = 'Plan re-enabled on customer storefront.';
      }
    } else {
      // mode === 'merge'
      const incomingSelling = body.customPrices && typeof body.customPrices === 'object' ? body.customPrices : {};
      const incomingCost = body.customCostPrices && typeof body.customCostPrices === 'object' ? body.customCostPrices : {};

      for (const [planId, rawVal] of Object.entries(incomingSelling)) {
        const basePlan = validPlansById.get(planId);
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

        if (VALID_CURATED_BY_ID.has(planId) && num === basePlan.sellingPrice) {
          delete nextCustomPrices[planId];
        } else {
          nextCustomPrices[planId] = num;
        }
      }

      for (const [planId, rawVal] of Object.entries(incomingCost)) {
        const basePlan = validPlansById.get(planId);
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

        if (VALID_CURATED_BY_ID.has(planId) && num === basePlan.costPrice) {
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
      customPlans: nextCustomPlans,
      disabledPlanIds: nextDisabledPlanIds,
      pricesUpdatedBy: auth.email,
      pricesUpdatedAt: updatedAt
    });

    return NextResponse.json({
      status: true,
      msg,
      customPrices: nextCustomPrices,
      customCostPrices: nextCustomCostPrices,
      customPlans: nextCustomPlans,
      disabledPlanIds: nextDisabledPlanIds,
      pricesUpdatedBy: auth.email,
      pricesUpdatedAt: updatedAt
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to update plan prices.';
    console.error('Admin plan-prices update error:', err);
    return NextResponse.json({ status: false, msg }, { status: 500 });
  }
}
