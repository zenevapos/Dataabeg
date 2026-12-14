import { NextRequest, NextResponse } from 'next/server';
import { SMEPlugClient } from '@/lib/smeplug';

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    const queryKey = searchParams.get('customKey');
    const headerKey = req.headers.get('x-smeplug-key');
    const customKey = queryKey || headerKey || undefined;

    const client = new SMEPlugClient(customKey);
    const configured = client.isConfigured();

    if (!configured) {
      return NextResponse.json({
        status: false,
        configured: false,
        balance: null,
        dispenseMode: 'UNCONFIGURED',
        msg: 'SMEPLUG_SECRET_KEY is not configured in server environment variables.'
      });
    }

    const result = await client.getBalance();
    const balanceNum =
      typeof result.data?.balance === 'number'
        ? result.data.balance
        : Number(String(result.data?.balance ?? '0').replace(/,/g, '')) || 0;

    // Also inspect live MTN dispense_method so admin can see if SMEPlug is in SIM vs WALLET mode
    let dispenseMode: 'WALLET' | 'SIM' | 'MIXED' | 'UNKNOWN' = 'UNKNOWN';
    try {
      const apiKey = (customKey || process.env.SMEPLUG_SECRET_KEY || '').trim();
      const plansRes = await fetch('https://smeplug.ng/api/v1/data/plans', {
        headers: { Authorization: `Bearer ${apiKey}` },
        cache: 'no-store'
      });
      if (plansRes.ok) {
        const plansJson = await plansRes.json();
        const mtnPlans: any[] = Array.isArray(plansJson?.data?.['1']) ? plansJson.data['1'] : [];
        const methods = Array.from(
          new Set(mtnPlans.map((p) => String(p.dispense_method || '').toUpperCase().trim()).filter(Boolean))
        );
        if (methods.length === 1 && methods[0] === 'WALLET') dispenseMode = 'WALLET';
        else if (methods.length === 1 && methods[0] === 'SIM') dispenseMode = 'SIM';
        else if (methods.length > 1) dispenseMode = 'MIXED';
      }
    } catch {}

    return NextResponse.json({
      ...result,
      configured: true,
      balance: balanceNum,
      dispenseMode
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json(
      { status: false, configured: false, balance: null, msg: errorMsg },
      { status: 500 }
    );
  }
}
