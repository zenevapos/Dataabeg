import { NextRequest, NextResponse } from 'next/server';
import { PaystackClient } from '@/lib/paystack';
import { CURATED_DATA_PLANS } from '@/lib/constants';
import { adminGetDoc, isFirebaseAdminConfigured } from '@/lib/firebaseAdmin';
import { generateTxReference } from '@/lib/utils';

export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { amount, email, reference, metadata, callback_url } = body;

    if (!amount || amount <= 0) {
      return NextResponse.json(
        { status: false, message: 'Valid amount is required.' },
        { status: 400 }
      );
    }

    const customerEmail = email || 'customer@dataabeg.com';
    const txRef = reference || generateTxReference('PAY');
    let authoritativeAmount = Number(amount);

    // Enforce authoritative server-side price (including admin-edited customPrices & imported customPlans) for data purchases
    if (
      metadata?.type === 'service_purchase' &&
      (!metadata?.serviceType || metadata?.serviceType === 'data') &&
      metadata?.planId &&
      metadata?.networkId
    ) {
      let settings: Record<string, any> | null = null;
      if (isFirebaseAdminConfigured()) {
        try {
          settings = await adminGetDoc('settings', 'general');
        } catch {}
      }
      const extraPlans = Array.isArray(settings?.customPlans) ? settings.customPlans : [];
      const matchedPlan = [...CURATED_DATA_PLANS, ...extraPlans].find(
        (p) => Number(p.planId) === Number(metadata.planId) && Number(p.networkId) === Number(metadata.networkId)
      );
      if (matchedPlan) {
        const disabledSet = new Set(
          Array.isArray(settings?.disabledPlanIds) ? settings.disabledPlanIds.map(String) : []
        );
        if (disabledSet.has(String(matchedPlan.id))) {
          return NextResponse.json(
            { status: false, message: 'This data bundle is currently unavailable. Please choose another plan.' },
            { status: 400 }
          );
        }
        let sellingPrice = matchedPlan.sellingPrice;
        const customPrice = settings?.customPrices?.[String(matchedPlan.id)];
        if (typeof customPrice === 'number' && Number.isFinite(customPrice) && customPrice > 0) {
          sellingPrice = Math.round(customPrice);
        }
        authoritativeAmount = sellingPrice;
      }
    }

    const client = new PaystackClient();
    const initRes = await client.initializeTransaction({
      amount: authoritativeAmount,
      email: customerEmail,
      reference: txRef,
      callback_url: callback_url || `${process.env.NEXT_PUBLIC_APP_URL || 'https://dataabeg.vercel.app'}/dashboard`,
      metadata: { ...(metadata || {}), amount: authoritativeAmount }
    });

    if (!initRes.status) {
      return NextResponse.json(
        { status: false, message: initRes.message || 'Could not initialize payment with Paystack.' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      status: true,
      message: 'Payment initialized successfully',
      data: initRes.data,
      reference: txRef
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : 'Internal server error';
    console.error('Paystack initialize error:', err);
    return NextResponse.json(
      { status: false, message: errorMsg },
      { status: 500 }
    );
  }
}

