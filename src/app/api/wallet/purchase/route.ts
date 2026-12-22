import { NextRequest, NextResponse } from 'next/server';
import { verifyUserRequest } from '@/lib/adminAuth';
import { adminAtomicWalletDelta, adminGetDoc, adminPatchDoc } from '@/lib/firebaseAdmin';
import { GladTidingsClient, isGladTidingsPlanUnavailableError } from '@/lib/gladtidings';
import { SMEPlugClient } from '@/lib/smeplug';
import { CURATED_DATA_PLANS } from '@/lib/constants';
import { sanitizeCustomerSuccessMessage, sanitizeGatewayError } from '@/lib/errorSanitizer';
import { generateTxReference, isValidNigerianPhone, normalizePhone } from '@/lib/utils';

type ServiceType = 'data' | 'airtime' | 'electricity' | 'cable';

/**
 * Atomic, server-side wallet purchase endpoint.
 * - Verifies caller identity via Firebase ID token (cannot spoof uid)
 * - Validates and computes authoritative price server-side
 * - Debits wallet atomically via Firestore `currentDocument.updateTime` precondition
 * - Dispatches to GladTidings
 * - Atomically refunds on the server if GladTidings fails (prevents client-side refund race exploits)
 */
export async function POST(req: NextRequest) {
  try {
    const auth = await verifyUserRequest(req);
    if (!auth.authenticated || !auth.uid) {
      return NextResponse.json(
        { status: false, msg: auth.error || 'Authentication required.' },
        { status: 401 }
      );
    }

    const body = await req.json();
    const serviceType: ServiceType = body.serviceType || 'data';
    const customToken =
      auth.isAdmin
        ? req.headers.get('x-gladtidings-key') || req.headers.get('x-smeplug-key') || undefined
        : undefined;

    let chargeAmount = 0;
    let txRef = String(body.customer_reference || '').trim() || generateTxReference(
      serviceType === 'electricity'
        ? 'ELEC'
        : serviceType === 'cable'
          ? 'CABL'
          : serviceType === 'airtime'
            ? 'AIR'
            : 'DABG'
    );

    let cleanPhone = '';
    let resolvedPlanName = '';
    let resolvedPlanSize = '';
    let resolvedPlanValidity = '';
    let resolvedPlanCategory = '';
    let resolvedPlanId: number | string | undefined;
    let resolvedCostPrice: number | undefined;
    let resolvedProvider: 'gladtidings' | 'smeplug' = 'gladtidings';
    let resolvedNetworkName = String(body.networkName || '').trim();
    let resolvedNetworkShort = String(body.network || '').trim();

    // Load admin settings once (custom plans, prices, disabled plans, activeProvider)
    let adminSettingsDoc: Record<string, any> | null = null;
    try {
      adminSettingsDoc = await adminGetDoc('settings', 'general');
    } catch {}

    // 1. Validate inputs & compute authoritative server-side chargeAmount
    if (serviceType === 'data') {
      const planId = Number(body.plan_id ?? body.plan);
      const netId = Number(body.network_id ?? body.network);
      cleanPhone = normalizePhone(String(body.phone || body.mobile_number || ''));

      if (!planId || !netId || !isValidNigerianPhone(cleanPhone)) {
        return NextResponse.json(
          { status: false, msg: 'Valid network, data plan, and 11-digit Nigerian phone number are required.' },
          { status: 400 }
        );
      }

      const settings = adminSettingsDoc;

      const extraPlans = Array.isArray(settings?.customPlans) ? settings.customPlans : [];
      const allKnownPlans = [...CURATED_DATA_PLANS, ...extraPlans];
      const curatedPlan = allKnownPlans.find(
        (p) => Number(p.planId) === planId && Number(p.networkId) === netId
      );
      if (!curatedPlan) {
        return NextResponse.json(
          { status: false, msg: 'Selected data plan is not recognized.' },
          { status: 400 }
        );
      }

      const disabledSet = new Set(
        Array.isArray(settings?.disabledPlanIds) ? settings.disabledPlanIds.map(String) : []
      );
      if (disabledSet.has(String(curatedPlan.id))) {
        return NextResponse.json(
          { status: false, msg: 'This data bundle is currently unavailable. Please choose another bundle.' },
          { status: 400 }
        );
      }

      // Check if admin configured custom pricing in Firestore settings/general
      let sellingPrice = curatedPlan.sellingPrice;
      const customPrice = settings?.customPrices?.[String(curatedPlan.id)];
      if (typeof customPrice === 'number' && Number.isFinite(customPrice) && customPrice > 0) {
        sellingPrice = customPrice;
      }

      let apiCostPrice = curatedPlan.costPrice;
      const customCost = settings?.customCostPrices?.[String(curatedPlan.id)];
      if (typeof customCost === 'number' && Number.isFinite(customCost) && customCost > 0) {
        apiCostPrice = customCost;
      }

      chargeAmount = Math.round(sellingPrice * 100) / 100;
      resolvedPlanId = curatedPlan.planId;
      resolvedCostPrice = Math.round(apiCostPrice * 100) / 100;
      resolvedPlanName = curatedPlan.name;
      resolvedPlanSize = curatedPlan.size;
      resolvedPlanValidity = curatedPlan.validity || '';
      resolvedPlanCategory = curatedPlan.category || '';
      resolvedNetworkShort = resolvedNetworkShort || curatedPlan.networkName;
      resolvedNetworkName = resolvedNetworkName || curatedPlan.networkName;
    } else if (serviceType === 'airtime') {
      const netId = Number(body.network_id ?? body.network);
      const faceAmount = Number(body.amount);
      cleanPhone = normalizePhone(String(body.phone || body.mobile_number || ''));

      if (!netId || !isValidNigerianPhone(cleanPhone)) {
        return NextResponse.json(
          { status: false, msg: 'Valid network and 11-digit Nigerian phone number are required.' },
          { status: 400 }
        );
      }
      if (!Number.isFinite(faceAmount) || faceAmount < 50 || faceAmount > 50000) {
        return NextResponse.json(
          { status: false, msg: 'Airtime amount must be between ₦50 and ₦50,000.' },
          { status: 400 }
        );
      }

      // Authoritative 2% discount computed server-side
      chargeAmount = Math.round(faceAmount * 0.98 * 100) / 100;
      resolvedPlanName = body.planName || `${resolvedNetworkShort || 'Airtime'} ₦${faceAmount} Airtime`;
      resolvedPlanSize = `₦${faceAmount}`;
    } else if (serviceType === 'electricity') {
      const discoId = Number(body.disco_id);
      const meterNumber = String(body.meter_number || '').trim();
      const amount = Number(body.amount);
      cleanPhone = normalizePhone(String(body.customer_phone || body.phone || ''));

      if (!discoId || !meterNumber || !Number.isFinite(amount) || amount < 500 || amount > 500000) {
        return NextResponse.json(
          { status: false, msg: 'Valid Disco, meter number, and amount (₦500 – ₦500,000) are required.' },
          { status: 400 }
        );
      }

      chargeAmount = Math.round(amount * 100) / 100;
      resolvedPlanName = body.planName || `${body.discoName || 'Electricity'} (${body.meter_type || 'Prepaid'})`;
      resolvedPlanSize = `Meter: ${meterNumber}`;
      resolvedNetworkShort = body.discoName || 'Electricity';
      resolvedNetworkName = body.discoName || 'Electricity';
    } else if (serviceType === 'cable') {
      const cableId = Number(body.cable_id);
      const cablePlanId = Number(body.cable_plan_id);
      const smartCardNumber = String(body.smart_card_number || '').trim();
      const amount = Number(body.amount);
      cleanPhone = normalizePhone(String(body.phone || ''));

      if (!cableId || !cablePlanId || !smartCardNumber || !Number.isFinite(amount) || amount < 500 || amount > 100000) {
        return NextResponse.json(
          { status: false, msg: 'Valid cable provider, package, smartcard number, and amount are required.' },
          { status: 400 }
        );
      }

      chargeAmount = Math.round(amount * 100) / 100;
      resolvedPlanName = body.planName || `${body.cableName || 'Cable TV'} - ${body.cablePlanName || 'Package'}`;
      resolvedPlanSize = `IUC: ${smartCardNumber}`;
      resolvedNetworkShort = body.cableName || 'Cable TV';
      resolvedNetworkName = body.cableName || 'Cable TV';
    } else {
      return NextResponse.json(
        { status: false, msg: 'Unsupported service type.' },
        { status: 400 }
      );
    }

    if (!Number.isFinite(chargeAmount) || chargeAmount <= 0) {
      return NextResponse.json(
        { status: false, msg: 'Invalid purchase amount.' },
        { status: 400 }
      );
    }

    // 2. Atomic wallet debit (optimistic concurrency — race-proof!)
    const debit = await adminAtomicWalletDelta(auth.uid, -chargeAmount, {
      minBalanceAfter: 0
    });

    if (!debit.ok) {
      return NextResponse.json(
        {
          status: false,
          msg: debit.error || 'Insufficient wallet balance.',
          newBalance: debit.previousBalance
        },
        { status: 400 }
      );
    }

    // 3. Dispatch to GladTidings or SMEPlug (supports activeProvider switching + automatic SMEPlug fallback on low balance)
    const client = new GladTidingsClient(customToken);
    const smePlugClient = new SMEPlugClient(
      (auth.isAdmin ? req.headers.get('x-smeplug-key') || undefined : undefined) ||
        process.env.SMEPLUG_SECRET_KEY ||
        adminSettingsDoc?.smeplugApiKey ||
        undefined
    );
    const preferSmePlug = adminSettingsDoc?.activeProvider === 'smeplug' && smePlugClient.isConfigured();
    let dispatchResult: { status: boolean; msg: string; data?: any; token?: string } = {
      status: false,
      msg: 'Gateway error'
    };

    const trySmePlugDispatch = async (): Promise<{ status: boolean; msg: string; data?: any } | null> => {
      if (!smePlugClient.isConfigured()) return null;
      if (serviceType === 'data') {
        const matches = await smePlugClient.findMatchingPlans({
          networkName: resolvedNetworkShort || resolvedNetworkName || String(body.network_id ?? body.network),
          size: resolvedPlanSize,
          validity: resolvedPlanValidity,
          maxCostPrice: chargeAmount
        });
        if (matches.length === 0) return null;

        let lastFailure: { status: boolean; msg: string; data?: any } | null = null;
        for (let idx = 0; idx < Math.min(3, matches.length); idx++) {
          const match = matches[idx];
          const smeRes = await smePlugClient.purchaseData({
            network_id: match.networkId,
            plan_id: match.planId,
            phone: cleanPhone,
            customer_reference: idx === 0 ? txRef : `${txRef}-R${idx}`
          });
          if (smeRes.status) {
            resolvedProvider = 'smeplug';
            resolvedPlanId = match.planId;
            resolvedCostPrice = match.costPrice;
            return {
              status: true,
              msg: sanitizeCustomerSuccessMessage(smeRes.data?.msg || smeRes.msg || `${match.name} dispensed successfully.`),
              data: smeRes.data
            };
          }
          lastFailure = {
            status: false,
            msg: smeRes.data?.msg || smeRes.msg || 'SMEPlug data dispensing failed.',
            data: smeRes.data
          };
        }
        return lastFailure;
      }
      if (serviceType === 'airtime') {
        const smeNetId = SMEPlugClient.resolveSmePlugNetworkId(
          resolvedNetworkShort || resolvedNetworkName || Number(body.network_id ?? body.network)
        );
        const smeRes = await smePlugClient.purchaseAirtime({
          network_id: smeNetId,
          phone: cleanPhone,
          amount: Number(body.amount),
          customer_reference: txRef
        });
        if (smeRes.status) {
          resolvedProvider = 'smeplug';
          return {
            status: true,
            msg: sanitizeCustomerSuccessMessage(smeRes.data?.msg || smeRes.msg || 'Airtime dispensed successfully.'),
            data: smeRes.data
          };
        }
        return {
          status: false,
          msg: smeRes.data?.msg || smeRes.msg || 'SMEPlug airtime dispensing failed.',
          data: smeRes.data
        };
      }
      return null;
    };

    const tryGladTidingsDispatch = async (): Promise<{ status: boolean; msg: string; data?: any; token?: string }> => {
      if (serviceType === 'data') {
        const netId = Number(body.network_id ?? body.network);
        const primaryPlanId = Number(body.plan_id ?? body.plan);
        const firstRes = await client.purchaseData({
          network: netId,
          plan: primaryPlanId,
          mobile_number: cleanPhone,
          Ported_number: true
        });
        if (firstRes.status || !isGladTidingsPlanUnavailableError(firstRes.msg)) {
          return firstRes;
        }

        // GladTidings explicitly rejected this specific plan ID as unavailable/disabled before dispensing.
        // Automatically try sibling GladTidings plans with the exact same network, size, compatible validity, and cost <= sellingPrice.
        const fallbacks = await client.findFallbackPlans({
          networkId: netId,
          size: resolvedPlanSize,
          validity: resolvedPlanValidity,
          maxCostPrice: chargeAmount,
          excludePlanId: primaryPlanId,
          preferredPlanType: resolvedPlanCategory
        });

        let lastRes = firstRes;
        for (const alt of fallbacks.slice(0, 5)) {
          console.log('[GladTidings Plan Auto-Fallback]', {
            txRef,
            failedPlanId: primaryPlanId,
            tryingPlanId: alt.planId,
            type: alt.planType,
            cost: alt.apiPrice
          });
          const altRes = await client.purchaseData({
            network: netId,
            plan: alt.planId,
            mobile_number: cleanPhone,
            Ported_number: true
          });
          if (altRes.status) {
            resolvedPlanId = alt.planId;
            resolvedCostPrice = alt.apiPrice;
            return altRes;
          }
          lastRes = altRes;
          if (!isGladTidingsPlanUnavailableError(altRes.msg)) {
            break;
          }
        }
        return lastRes;
      }
      if (serviceType === 'airtime') {
        return client.purchaseAirtime({
          network: Number(body.network_id ?? body.network),
          amount: Number(body.amount),
          mobile_number: cleanPhone,
          Ported_number: true
        });
      }
      if (serviceType === 'electricity') {
        return client.rechargeMeter({
          disco_name: Number(body.disco_id),
          amount: Number(body.amount),
          meter_number: String(body.meter_number).trim(),
          MeterType: body.meter_type === 'Postpaid' ? 'Postpaid' : 'Prepaid',
          Customer_Phone: cleanPhone || debit.phoneNumber || '08000000000',
          customer_name: body.customer_name || 'Customer',
          customer_address: body.customer_address || 'Customer Address'
        });
      }
      return client.subscribeCable({
        cablename: Number(body.cable_id),
        cableplan: Number(body.cable_plan_id),
        smart_card_number: String(body.smart_card_number).trim()
      });
    };

    try {
      if (preferSmePlug && (serviceType === 'data' || serviceType === 'airtime')) {
        const smeAttempt = await trySmePlugDispatch();
        if (smeAttempt && smeAttempt.status) {
          dispatchResult = smeAttempt;
        } else {
          dispatchResult = await tryGladTidingsDispatch();
          if (dispatchResult.status) resolvedProvider = 'gladtidings';
        }
      } else {
        dispatchResult = await tryGladTidingsDispatch();
        if (dispatchResult.status) {
          resolvedProvider = 'gladtidings';
        } else if (serviceType === 'data' || serviceType === 'airtime') {
          // Automatic fallback to SMEPlug when GladTidings fails (e.g. insufficient float)
          const smeFallback = await trySmePlugDispatch();
          if (smeFallback && smeFallback.status) {
            dispatchResult = smeFallback;
          }
        }
      }
    } catch (dispatchErr: unknown) {
      const errMsg = dispatchErr instanceof Error ? dispatchErr.message : 'Gateway network error';
      console.error('[Wallet Purchase Dispatch Exception]', { txRef, uid: auth.uid, errMsg });
      const refund = await adminAtomicWalletDelta(auth.uid, +chargeAmount);
      return NextResponse.json(
        {
          status: false,
          msg: sanitizeGatewayError(errMsg, {
            isAdmin: auth.isAdmin,
            walletProtected: refund.ok
          }),
          refunded: refund.ok,
          newBalance: refund.ok ? refund.newBalance : debit.newBalance,
          customer_reference: txRef
        },
        { status: 502 }
      );
    }

    if (!dispatchResult.status) {
      console.warn('[Wallet Purchase Dispatch Failed]', {
        txRef,
        uid: auth.uid,
        provider: resolvedProvider,
        rawMsg: dispatchResult.msg
      });
      // Atomic server-side refund of exact debited amount
      const refund = await adminAtomicWalletDelta(auth.uid, +chargeAmount);
      return NextResponse.json({
        status: false,
        msg: sanitizeGatewayError(dispatchResult.msg, {
          isAdmin: auth.isAdmin,
          walletProtected: refund.ok
        }),
        ...(auth.isAdmin ? { data: dispatchResult.data } : {}),
        refunded: refund.ok,
        newBalance: refund.ok ? refund.newBalance : debit.newBalance,
        customer_reference: txRef
      });
    }

    // 4. Success: save authoritative completed order directly to Firestore via Admin
    const nowIso = new Date().toISOString();
    const generatedToken = dispatchResult.token || dispatchResult.data?.token || '';
    const safeSuccessMsg = sanitizeCustomerSuccessMessage(dispatchResult.msg);
    const orderRecord: Record<string, any> = {
      id: txRef,
      reference: txRef,
      userId: auth.uid,
      userEmail: auth.email || debit.userEmail || '',
      smeplugReference: dispatchResult.data?.reference || dispatchResult.data?.ident || `${String(resolvedProvider) === 'smeplug' ? 'SME' : 'GT'}_${Date.now()}`,
      provider: resolvedProvider,
      network: resolvedNetworkShort || 'VTU',
      networkName: resolvedNetworkName || resolvedNetworkShort || 'VTU',
      phone: cleanPhone || debit.phoneNumber || '',
      phoneNumber: cleanPhone || debit.phoneNumber || '',
      planName: resolvedPlanName,
      planSize: resolvedPlanSize,
      ...(resolvedPlanId !== undefined ? { planId: resolvedPlanId } : {}),
      ...(resolvedCostPrice !== undefined
        ? {
            costPrice: resolvedCostPrice,
            grossProfit: Math.round((chargeAmount - resolvedCostPrice) * 100) / 100
          }
        : {}),
      amount: chargeAmount,
      amountPaid: chargeAmount,
      status: 'SUCCESS',
      statusMessage: safeSuccessMsg,
      paymentMethod: 'WALLET',
      serviceType,
      createdAt: nowIso,
      timestamp: nowIso,
      completedAt: nowIso,
      updatedAt: nowIso
    };

    if (generatedToken) orderRecord.meterToken = generatedToken;
    if (body.meter_number) orderRecord.meterNumber = String(body.meter_number).trim();
    if (body.customer_name) orderRecord.customerName = String(body.customer_name);
    if (body.smart_card_number) orderRecord.smartCardNumber = String(body.smart_card_number).trim();
    if (body.cableName) orderRecord.cableName = String(body.cableName);
    if (body.cablePlanName) orderRecord.cablePlanName = String(body.cablePlanName);

    await adminPatchDoc('orders', txRef, orderRecord);

    return NextResponse.json({
      status: true,
      msg: safeSuccessMsg,
      ...(auth.isAdmin ? { data: dispatchResult.data } : {}),
      token: generatedToken,
      order: orderRecord,
      newBalance: debit.newBalance,
      customer_reference: txRef
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : 'Wallet purchase processing failed';
    console.error('Wallet purchase route error:', err);
    return NextResponse.json(
      {
        status: false,
        msg: sanitizeGatewayError(errorMsg, { isAdmin: false, walletProtected: true })
      },
      { status: 500 }
    );
  }
}

