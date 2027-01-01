import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore';
import { db, firebaseConfig } from './firebase';
import { adminGetDoc, adminPatchDoc, isFirebaseAdminConfigured } from './firebaseAdmin';
import { saveOrderToFirestore } from './firebaseDb';
import { GladTidingsClient, isGladTidingsPlanUnavailableError } from './gladtidings';
import { SMEPlugClient } from './smeplug';
import { CURATED_DATA_PLANS } from './constants';
import { sanitizeCustomerSuccessMessage, sanitizeGatewayError } from './errorSanitizer';
import { sendPushToUser } from './pushDispatch';
import { Transaction } from './types';

const FIRESTORE_REST_BASE = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/(default)/documents`;

/**
 * Fallback helper when FIREBASE_SERVICE_ACCOUNT_KEY is not configured:
 * Updates walletBalance via Firestore REST API using the user's Firebase ID Token.
 */
async function updateWalletWithIdToken(
  uid: string,
  newBalance: number,
  idToken: string
): Promise<boolean> {
  try {
    const url = `${FIRESTORE_REST_BASE}/users/${encodeURIComponent(uid)}?updateMask.fieldPaths=walletBalance`;
    const res = await fetch(url, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`
      },
      body: JSON.stringify({
        fields: {
          walletBalance: { doubleValue: newBalance }
        }
      }),
      cache: 'no-store'
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(`Firestore REST wallet update failed (${res.status}):`, errText);
      return false;
    }
    return true;
  } catch (err) {
    console.warn('Firestore REST wallet update error:', err);
    return false;
  }
}

/**
 * Idempotently credit a user's wallet after a verified Paystack payment.
 * - Uses zero-dependency Firebase Service Account OAuth2 Admin REST API when
 *   FIREBASE_SERVICE_ACCOUNT_KEY is configured (works 100% in background webhooks
 *   even if the user closes the app).
 * - Falls back to authenticated user ID token REST API if service account is absent.
 */
export async function creditWalletIdempotently(params: {
  uid: string;
  amount: number;
  paymentRef: string;
  customerEmail?: string;
  channel?: string;
  firebaseIdToken?: string;
  customPlanName?: string;
  customStatusMessage?: string;
}): Promise<{
  credited: boolean;
  alreadyCredited: boolean;
  newBalance: number;
  requiresClientSync: boolean;
}> {
  const {
    uid,
    amount,
    paymentRef,
    customerEmail,
    channel = 'card',
    firebaseIdToken,
    customPlanName,
    customStatusMessage
  } = params;

  const useAdmin = isFirebaseAdminConfigured();

  // 1. Check idempotency: has this paymentRef already been credited?
  let existingOrder: Record<string, any> | null = null;
  if (useAdmin) {
    existingOrder = await adminGetDoc('orders', paymentRef);
  } else {
    try {
      const orderSnap = await getDoc(doc(db, 'orders', paymentRef));
      if (orderSnap.exists()) existingOrder = orderSnap.data();
    } catch {}
  }

  // 2. Read current user wallet balance
  let userData: Record<string, any> | null = null;
  if (useAdmin) {
    userData = await adminGetDoc('users', uid);
  } else {
    try {
      const userSnap = await getDoc(doc(db, 'users', uid));
      if (userSnap.exists()) userData = userSnap.data();
    } catch {}
  }

  const currentBalance = Number(userData?.walletBalance || 0);
  const userPhone = userData?.phoneNumber || '';

  if (existingOrder?.walletCredited === true) {
    return {
      credited: true,
      alreadyCredited: true,
      newBalance: currentBalance,
      requiresClientSync: false
    };
  }

  const newBalance = Math.round((currentBalance + amount) * 100) / 100;
  let walletUpdated = false;

  // 3. Update user's walletBalance — prefer Admin Service Account OAuth2 (bypasses rules, works in webhooks!)
  if (useAdmin) {
    walletUpdated = await adminPatchDoc('users', uid, {
      walletBalance: newBalance
    });
  }

  // 4. Fallback: use logged-in user's Firebase ID token
  if (!walletUpdated && firebaseIdToken) {
    walletUpdated = await updateWalletWithIdToken(uid, newBalance, firebaseIdToken);
  }

  // 5. Final fallback: standard Firestore SDK write
  if (!walletUpdated) {
    try {
      const userRef = doc(db, 'users', uid);
      await setDoc(
        userRef,
        {
          walletBalance: newBalance,
          updatedAt: serverTimestamp()
        },
        { merge: true }
      );
      walletUpdated = true;
    } catch (err: any) {
      console.warn('Direct Firestore SDK wallet write blocked by rules:', err?.code || err?.message);
    }
  }

  // 6. Record the completed funding transaction in `orders/{paymentRef}`
  const nowIso = new Date().toISOString();
  const orderRecord: Record<string, any> = {
    id: paymentRef,
    reference: paymentRef,
    userId: uid,
    userEmail: customerEmail || userData?.email || '',
    network: 'Paystack',
    networkName: 'Paystack',
    phone: userPhone || customerEmail || 'Wallet Top-up',
    phoneNumber: userPhone || customerEmail || 'Wallet Top-up',
    planName: customPlanName || `Instant Wallet Funding (Paystack ${channel.toUpperCase()})`,
    planSize: `+₦${amount.toLocaleString()}`,
    amount,
    amountPaid: amount,
    status: 'SUCCESS',
    statusMessage: walletUpdated
      ? customStatusMessage || `Successfully credited ₦${amount.toLocaleString()} to wallet balance.`
      : `Payment verified (₦${amount.toLocaleString()}); awaiting wallet sync.`,
    paymentMethod: 'PAYSTACK',
    timestamp: existingOrder?.timestamp || existingOrder?.createdAt || nowIso,
    createdAt: existingOrder?.createdAt || nowIso,
    completedAt: nowIso,
    serviceType: 'wallet_funding',
    walletCredited: walletUpdated
  };

  if (useAdmin) {
    await adminPatchDoc('orders', paymentRef, orderRecord);
    if (walletUpdated) {
      // Fire instant native push so mobile users who transferred from their bank app jump back in and buy!
      sendPushToUser({
        uid,
        email: customerEmail || userData?.email || '',
        title: `Wallet Credited: +₦${Math.round(amount).toLocaleString()} 💰`,
        body: `Your DataAbeg balance is now ₦${Math.round(newBalance).toLocaleString()}. Tap to grab cheap MTN, Airtel & Glo data in 5 secs!`,
        url: '/dashboard/data',
        tag: `wallet-credit-${paymentRef}`
      }).catch(() => {});
    }
  } else {
    try {
      await saveOrderToFirestore(orderRecord as Transaction);
    } catch (err) {
      console.warn('Could not record wallet funding order:', err);
    }
  }

  return {
    credited: walletUpdated,
    alreadyCredited: false,
    newBalance,
    requiresClientSync: !walletUpdated
  };
}

/**
 * Idempotently fulfills a direct Paystack service purchase (Data, Airtime, Cable, Electricity).
 * - Checks & locks `orders/{reference}` BEFORE calling GladTidings so a payment can NEVER
 *   be dispensed twice.
 * - If GladTidings fails and the user has a UID, automatically refunds the paid amount into
 *   their DataAbeg wallet so they never lose money.
 */
export async function fulfillServicePurchaseIdempotently(params: {
  reference: string;
  amountInNaira: number;
  metadata: Record<string, any>;
  customerEmail?: string;
  customerPhone?: string;
  channel?: string;
  firebaseIdToken?: string;
}): Promise<{
  status: boolean;
  alreadyProcessed: boolean;
  autoRefundedToWallet: boolean;
  message: string;
  order: Transaction;
}> {
  const {
    reference,
    amountInNaira,
    metadata,
    customerEmail,
    customerPhone,
    channel = 'card',
    firebaseIdToken
  } = params;

  const useAdmin = isFirebaseAdminConfigured();

  // 1. Check idempotency lock so webhook + browser redirect can NEVER double-dispense
  let existing: Record<string, any> | null = null;
  if (useAdmin) {
    existing = await adminGetDoc('orders', reference);
  } else {
    try {
      const snap = await getDoc(doc(db, 'orders', reference));
      if (snap.exists()) existing = snap.data();
    } catch {}
  }

  if (
    existing &&
    (existing.status === 'SUCCESS' ||
      existing.status === 'successful' ||
      existing.status === 'PROCESSING' ||
      existing.autoRefundedToWallet === true)
  ) {
    return {
      status: existing.status === 'SUCCESS' || existing.status === 'successful',
      alreadyProcessed: true,
      autoRefundedToWallet: Boolean(existing.autoRefundedToWallet),
      message:
        existing.status === 'PROCESSING'
          ? 'Order is currently being dispensed.'
          : 'Order was already processed.',
      order: existing as Transaction
    };
  }

  const nowIso = new Date().toISOString();

  // Acquire PROCESSING lock before calling GladTidings
  const processingDoc = {
    id: reference,
    reference,
    userId: metadata.uid || '',
    userEmail: metadata.userEmail || customerEmail || '',
    network: metadata.networkName || 'Paystack',
    networkName: metadata.networkName || 'Paystack',
    phone: metadata.phone || customerPhone || '',
    phoneNumber: metadata.phone || customerPhone || '',
    planName: metadata.planName || 'Mobile Service Top-Up',
    planSize: metadata.planSize || '',
    amount: amountInNaira,
    amountPaid: amountInNaira,
    status: 'PROCESSING',
    statusMessage: 'Payment verified. Dispensing service...',
    paymentMethod: 'PAYSTACK',
    serviceType: metadata.serviceType || 'data',
    timestamp: nowIso,
    createdAt: nowIso
  };

  if (useAdmin) {
    await adminPatchDoc('orders', reference, processingDoc);
  } else {
    try {
      await saveOrderToFirestore(processingDoc as Transaction);
    } catch {}
  }

  // 2. Dispatch via GladTidings
  const gladtidings = new GladTidingsClient();
  let dispatchResult: any = { status: false, msg: 'Gateway error' };
  let token = '';

  try {
    if (metadata.serviceType === 'electricity') {
      dispatchResult = await gladtidings.rechargeMeter({
        disco_name: Number(metadata.discoId),
        meter_number: String(metadata.meterNumber).trim(),
        amount: Number(metadata.amount),
        MeterType: metadata.meterType?.toLowerCase() === 'postpaid' ? 'Postpaid' : 'Prepaid',
        Customer_Phone: metadata.phone || '',
        customer_name: metadata.customerName,
        customer_address: metadata.customerAddress
      });
      token = dispatchResult.token || dispatchResult.data?.token || '';
    } else if (metadata.serviceType === 'cable') {
      dispatchResult = await gladtidings.subscribeCable({
        cablename: Number(metadata.cableId),
        cableplan: Number(metadata.cablePlanId),
        smart_card_number: String(metadata.smartCardNumber).trim()
      });
    } else if (metadata.serviceType === 'airtime') {
      dispatchResult = await gladtidings.purchaseAirtime({
        network: Number(metadata.networkId),
        mobile_number: metadata.phone,
        amount: Number(metadata.amount),
        Ported_number: true,
        airtime_type: 'VTU'
      });
    } else {
      // Server-side authoritative price check (including admin-edited customPrices & imported customPlans)
      let settings: Record<string, any> | null = null;
      if (useAdmin) {
        try {
          settings = await adminGetDoc('settings', 'general');
        } catch {}
      }
      const extraPlans = Array.isArray(settings?.customPlans) ? settings.customPlans : [];
      const matchedPlan = [...CURATED_DATA_PLANS, ...extraPlans].find(
        (p) => Number(p.planId) === Number(metadata.planId) && Number(p.networkId) === Number(metadata.networkId)
      );
      let requiredPrice = matchedPlan ? matchedPlan.sellingPrice : 0;
      let resolvedCostPrice = matchedPlan ? matchedPlan.costPrice : 0;
      if (matchedPlan) {
        const customPrice = settings?.customPrices?.[String(matchedPlan.id)];
        if (typeof customPrice === 'number' && Number.isFinite(customPrice) && customPrice > 0) {
          requiredPrice = Math.round(customPrice);
        }
        const customCost = settings?.customCostPrices?.[String(matchedPlan.id)];
        if (typeof customCost === 'number' && Number.isFinite(customCost) && customCost > 0) {
          resolvedCostPrice = Math.round(customCost);
        }
      }
      if (matchedPlan) {
        (processingDoc as Record<string, any>).planId = matchedPlan.planId;
        (processingDoc as Record<string, any>).costPrice = resolvedCostPrice;
        (processingDoc as Record<string, any>).grossProfit = Math.round(
          ((requiredPrice || amountInNaira) - resolvedCostPrice) * 100
        ) / 100;
      }

      if (requiredPrice > 0 && amountInNaira + 0.01 < requiredPrice) {
        dispatchResult = {
          status: false,
          msg: `Amount paid (₦${amountInNaira.toLocaleString()}) is below the current bundle price (₦${requiredPrice.toLocaleString()}).`
        };
      } else {
        const smePlugClient = new SMEPlugClient(
          process.env.SMEPLUG_SECRET_KEY || settings?.smeplugApiKey || undefined
        );
        const preferSmePlug = settings?.activeProvider === 'smeplug' && smePlugClient.isConfigured();

        const trySmeData = async () => {
          if (!smePlugClient.isConfigured() || !matchedPlan) return null;
          const matches = await smePlugClient.findMatchingPlans({
            networkName: matchedPlan.networkName,
            size: matchedPlan.size,
            validity: matchedPlan.validity,
            maxCostPrice: requiredPrice || amountInNaira
          });
          if (matches.length === 0) return null;
          for (let idx = 0; idx < Math.min(3, matches.length); idx++) {
            const match = matches[idx];
            const res = await smePlugClient.purchaseData({
              network_id: match.networkId,
              plan_id: match.planId,
              phone: metadata.phone,
              customer_reference: idx === 0 ? reference : `${reference}-R${idx}`
            });
            if (res.status) {
              (processingDoc as Record<string, any>).provider = 'smeplug';
              (processingDoc as Record<string, any>).planId = match.planId;
              (processingDoc as Record<string, any>).costPrice = match.costPrice;
              (processingDoc as Record<string, any>).grossProfit = Math.round(
                ((requiredPrice || amountInNaira) - match.costPrice) * 100
              ) / 100;
              return {
                status: true,
                msg: sanitizeCustomerSuccessMessage(res.data?.msg || res.msg || `${match.name} dispensed successfully.`),
                data: res.data
              };
            }
          }
          return null;
        };

        const tryGladTidingsData = async () => {
          const netId = Number(metadata.networkId);
          const primaryPlanId = Number(metadata.planId);
          const firstRes = await gladtidings.purchaseData({
            network: netId,
            plan: primaryPlanId,
            mobile_number: metadata.phone,
            Ported_number: true
          });
          if (firstRes.status || !isGladTidingsPlanUnavailableError(firstRes.msg) || !matchedPlan) {
            return firstRes;
          }
          const fallbacks = await gladtidings.findFallbackPlans({
            networkId: netId,
            size: matchedPlan.size,
            validity: matchedPlan.validity,
            maxCostPrice: requiredPrice || amountInNaira,
            excludePlanId: primaryPlanId,
            preferredPlanType: matchedPlan.category
          });
          let lastRes = firstRes;
          for (const alt of fallbacks.slice(0, 5)) {
            const altRes = await gladtidings.purchaseData({
              network: netId,
              plan: alt.planId,
              mobile_number: metadata.phone,
              Ported_number: true
            });
            if (altRes.status) {
              (processingDoc as Record<string, any>).provider = 'gladtidings';
              (processingDoc as Record<string, any>).planId = alt.planId;
              (processingDoc as Record<string, any>).costPrice = alt.apiPrice;
              (processingDoc as Record<string, any>).grossProfit =
                Math.round(((requiredPrice || amountInNaira) - alt.apiPrice) * 100) / 100;
              return altRes;
            }
            lastRes = altRes;
            if (!isGladTidingsPlanUnavailableError(altRes.msg)) break;
          }
          return lastRes;
        };

        if (preferSmePlug) {
          const smeOk = await trySmeData();
          if (smeOk) {
            dispatchResult = smeOk;
          } else {
            dispatchResult = await tryGladTidingsData();
          }
        } else {
          dispatchResult = await tryGladTidingsData();
          if (!dispatchResult.status) {
            const smeFallback = await trySmeData();
            if (smeFallback) {
              dispatchResult = smeFallback;
            }
          }
        }
      }
    }
  } catch (err: any) {
    dispatchResult = { status: false, msg: err?.message || 'Service dispensing failed.' };
  }

  // 3. Auto-refund into user's DataAbeg wallet if dispensing failed!
  let autoRefundedToWallet = false;
  if (!dispatchResult.status) {
    console.warn('[Paystack Fulfillment Dispatch Failed]', {
      reference,
      uid: metadata.uid || '',
      rawMsg: dispatchResult.msg
    });
  }
  if (!dispatchResult.status && metadata.uid) {
    try {
      const safeRefundMessage = sanitizeGatewayError(dispatchResult.msg, {
        isAdmin: false,
        walletProtected: true,
        refundedAmount: amountInNaira
      });
      const refundRes = await creditWalletIdempotently({
        uid: metadata.uid,
        amount: amountInNaira,
        paymentRef: `REFUND-${reference}`,
        customerEmail: metadata.userEmail || customerEmail,
        channel,
        firebaseIdToken,
        customPlanName: `Auto-Refund for Order (${metadata.planName || reference})`,
        customStatusMessage: safeRefundMessage
      });
      autoRefundedToWallet = refundRes.credited;
    } catch (refundErr) {
      console.error('Auto-refund to wallet failed:', refundErr);
    }
  }

  const finalStatusMessage = dispatchResult.status
    ? sanitizeCustomerSuccessMessage(dispatchResult.msg || 'Transaction processed via Paystack live checkout.')
    : sanitizeGatewayError(dispatchResult.msg, {
        isAdmin: false,
        walletProtected: autoRefundedToWallet,
        refundedAmount: autoRefundedToWallet ? amountInNaira : undefined
      });

  const orderTx: Transaction & { autoRefundedToWallet?: boolean } = {
    id: reference,
    reference,
    userId: metadata.uid || '',
    userEmail: metadata.userEmail || customerEmail || '',
    smeplugReference: dispatchResult.data?.reference || dispatchResult.data?.ident || `GT_${Date.now()}`,
    network: metadata.networkName || 'Paystack',
    networkName: metadata.networkName || 'Paystack',
    phone: metadata.phone || customerPhone || '',
    phoneNumber: metadata.phone || customerPhone || '',
    planName: metadata.planName || 'Mobile Service Top-Up',
    planSize: metadata.planSize || '',
    amount: amountInNaira,
    amountPaid: amountInNaira,
    status: dispatchResult.status ? 'SUCCESS' : 'FAILED',
    statusMessage: finalStatusMessage,
    paymentMethod: 'PAYSTACK',
    createdAt: nowIso,
    completedAt: new Date().toISOString(),
    serviceType: metadata.serviceType || 'data',
    meterToken: token,
    meterNumber: metadata.meterNumber,
    customerName: metadata.customerName,
    smartCardNumber: metadata.smartCardNumber,
    cableName: metadata.cableName,
    cablePlanName: metadata.cablePlanName,
    autoRefundedToWallet
  };

  const pd = processingDoc as Record<string, any>;
  if (useAdmin) {
    await adminPatchDoc('orders', reference, {
      ...orderTx,
      ...(pd.provider ? { provider: pd.provider } : {}),
      ...(pd.planId !== undefined ? { planId: pd.planId } : {}),
      ...(pd.costPrice !== undefined ? { costPrice: pd.costPrice } : {}),
      ...(pd.grossProfit !== undefined ? { grossProfit: pd.grossProfit } : {}),
      timestamp: nowIso
    });
  } else {
    await saveOrderToFirestore(orderTx);
  }

  return {
    status: Boolean(dispatchResult.status),
    alreadyProcessed: false,
    autoRefundedToWallet,
    message: finalStatusMessage,
    order: orderTx
  };
}
