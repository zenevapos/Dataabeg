/**
 * Sanitizes upstream telecom gateway errors and status messages so regular
 * DataAbeg customers NEVER see wholesale supplier names (GladTidings, SMEPlug),
 * merchant wallet/float notices, SIM dispense mode errors, IP whitelist errors,
 * API keys/tokens, or raw HTML/500 gateway dumps.
 *
 * Signed-in admins (`isAdmin: true`) still receive diagnostic details so they
 * can immediately tell when dispenser float is low or a gateway needs attention.
 */

export interface SanitizeGatewayErrorOptions {
  isAdmin?: boolean;
  /** True when the customer's wallet was NOT debited (or has already been refunded). */
  walletProtected?: boolean;
  /** Optional Naira amount already refunded to the customer's DataAbeg wallet. */
  refundedAmount?: number;
}

const CUSTOMER_WALLET_PATTERN =
  /you have ₦|you need ₦|top up your wallet|fund your wallet|switch to paystack/i;

const SAFE_CUSTOMER_VALIDATION_PATTERN =
  /below the current bundle price|please login to pay|amount must be between|minimum electricity recharge|could not launch paystack|valid network|valid disco|valid cable|not recognized|currently unavailable|authentication required|invalid purchase amount|unsupported service type|automatically refunded to your dataabeg wallet|your wallet was not charged/i;

const VENDOR_OR_MERCHANT_LEAK_PATTERN =
  /gladtidings|glad\s*tidings|smeplug|sme\s*plug|merchant\s*account|fund your balance|active\s*sim|wallet\s*dispense|sim to dispense|dispense plan|whitelisted\s*ip|whitelist|api\s*token|api\s*key|secret\s*key|authentication credentials|unauthorized|forbidden|gateway\s*notice|phusion\s*passenger|<!doctype|<html|<style|bad\s*gateway|internal\s*server\s*error|econnrefused|etimedout|enotfound|proxied|proxy|timed\s*out|network error communicating with|status\s*50[0-9]|http\s*50[0-9]|http\s*40[13]/i;

const UPSTREAM_FLOAT_PATTERN =
  /insufficient|low\s*balance|topup due to insufficient|not enough balance|wallet balance on merchant|fund your balance|out of stock/i;

const PLAN_UNAVAILABLE_PATTERN =
  /not available on this network|plan not available|invalid plan|plan.*disabled/i;

const PHONE_INVALID_PATTERN =
  /invalid.*(phone|mobile|number)|blacklist|11-digit|11 digits|valid nigerian/i;

const DUPLICATE_PATTERN =
  /duplicate|already processed|recent transaction|try again in a few seconds/i;

export function extractRawErrorMessage(input: unknown): string {
  if (!input) return '';
  if (typeof input === 'string') return input.trim();
  if (input instanceof Error) return (input.message || '').trim();
  if (Array.isArray(input)) {
    return input
      .map((item) =>
        typeof item === 'object' && item !== null ? extractRawErrorMessage(item) : String(item)
      )
      .filter(Boolean)
      .join(', ');
  }
  if (typeof input === 'object') {
    const obj = input as Record<string, unknown>;
    const candidate = obj.msg ?? obj.message ?? obj.detail ?? obj.error ?? obj.reason;
    if (candidate) return extractRawErrorMessage(candidate);
    try {
      return JSON.stringify(obj);
    } catch {
      return '';
    }
  }
  return String(input).trim();
}

/**
 * Cleans a success status message so wholesale supplier names never appear on customer receipts.
 */
export function sanitizeCustomerSuccessMessage(rawMsg?: string): string {
  const text = (rawMsg || '').trim();
  if (!text) return 'Transaction completed successfully.';
  if (/gladtidings|glad\s*tidings|smeplug|sme\s*plug/i.test(text)) {
    return 'Transaction completed successfully via DataAbeg Instant Network.';
  }
  return text;
}

/**
 * Returns a clean, reassuring message for customers, or diagnostic info for admins.
 */
export function sanitizeGatewayError(
  rawInput: unknown,
  options: SanitizeGatewayErrorOptions = {}
): string {
  const { isAdmin = false, walletProtected = true, refundedAmount } = options;
  const rawMsg = extractRawErrorMessage(rawInput);
  const lower = rawMsg.toLowerCase();

  // 0. Avoid double-prefixing already-formatted admin diagnostics
  if (isAdmin && /^admin\s+(notice|alert):/i.test(rawMsg)) {
    return rawMsg;
  }

  // 1. Preserve genuine customer-wallet balance messages ("Insufficient wallet balance. You have ₦X...")
  if (CUSTOMER_WALLET_PATTERN.test(rawMsg) && !VENDOR_OR_MERCHANT_LEAK_PATTERN.test(rawMsg)) {
    return rawMsg;
  }

  // 2. Preserve our own safe local validation & already-sanitized messages (zero supplier/float leaks)
  if (
    SAFE_CUSTOMER_VALIDATION_PATTERN.test(rawMsg) &&
    !VENDOR_OR_MERCHANT_LEAK_PATTERN.test(rawMsg) &&
    !UPSTREAM_FLOAT_PATTERN.test(rawMsg)
  ) {
    return rawMsg;
  }

  const refundTail =
    typeof refundedAmount === 'number' && refundedAmount > 0
      ? `₦${refundedAmount.toLocaleString()} has been automatically refunded to your DataAbeg wallet.`
      : walletProtected
        ? 'Your wallet was NOT charged.'
        : 'Please check your Transactions or contact Support.';

  // 3. Raw HTML / 5xx server hiccup
  if (
    lower.includes('<!doctype') ||
    lower.includes('<html') ||
    lower.includes('<style') ||
    lower.includes('phusion passenger')
  ) {
    return isAdmin
      ? 'Admin Alert: Upstream telecom gateway returned an HTML 5xx error page.'
      : `The telecom network is experiencing a brief hiccup right now. ${refundTail} Please try again in a few minutes.`;
  }

  // 4. Plan unavailable on carrier
  if (PLAN_UNAVAILABLE_PATTERN.test(rawMsg)) {
    return isAdmin
      ? `Admin Alert: Carrier rejected plan (${rawMsg}).`
      : `This bundle is temporarily unavailable from the network carrier. ${refundTail} Please choose another plan.`;
  }

  // 5. Invalid / blacklisted phone number
  if (PHONE_INVALID_PATTERN.test(rawMsg)) {
    return `The phone number entered could not be processed by the mobile network. ${refundTail} Please double-check the number and try again.`;
  }

  // 6. Duplicate rapid transaction
  if (DUPLICATE_PATTERN.test(rawMsg)) {
    return `A similar order was just submitted for this number. ${refundTail} Please wait a minute and check your Transactions before retrying.`;
  }

  // 7. Merchant float / insufficient dispenser balance / active SIM / supplier leaks
  if (UPSTREAM_FLOAT_PATTERN.test(rawMsg) || VENDOR_OR_MERCHANT_LEAK_PATTERN.test(rawMsg)) {
    if (isAdmin) {
      return `Admin Notice: ${rawMsg}`;
    }
    return `Service delivery is temporarily busy right now. ${refundTail} Please try again in a few minutes or chat with Support for instant assistance.`;
  }

  // 8. Default fallback: shield all opaque upstream errors from regular customers
  if (!rawMsg) {
    return `We couldn't complete this order right now. ${refundTail} Please try again in a few minutes or chat with Support.`;
  }

  if (isAdmin) {
    return `Admin Notice: ${rawMsg}`;
  }

  return `Service delivery is temporarily unavailable right now. ${refundTail} Please try again in a few minutes or chat with Support for instant assistance.`;
}
