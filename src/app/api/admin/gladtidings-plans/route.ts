import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminRequest } from '@/lib/adminAuth';
import { GladTidingsClient } from '@/lib/gladtidings';

export const runtime = 'nodejs';

/**
 * Admin-only endpoint that pulls GladTidings' live data plan catalog & wholesale API prices.
 * Allows authorized admins to sync cost changes and import any GladTidings bundle into DataAbeg.
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await verifyAdminRequest(req);
    if (!auth.authorized || !auth.email) {
      return NextResponse.json(
        { status: false, msg: auth.error || 'Only authorized DataAbeg admins can sync GladTidings plans.' },
        { status: 401 }
      );
    }

    const client = new GladTidingsClient();
    const res = await client.getLiveDataPlans();

    if (!res.status) {
      return NextResponse.json(
        { status: false, msg: res.msg || 'Could not load GladTidings plans.', plans: [] },
        { status: 502 }
      );
    }

    return NextResponse.json({
      status: true,
      count: res.plans.length,
      fetchedAt: new Date().toISOString(),
      plans: res.plans
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Failed to fetch live GladTidings catalog.';
    return NextResponse.json({ status: false, msg, plans: [] }, { status: 500 });
  }
}
