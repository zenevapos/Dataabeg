'use client';

import React, { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { X, Zap, ArrowRight, Sparkles, Clock } from 'lucide-react';
import NetworkLogo from '@/components/NetworkLogo';

const DISMISS_KEY = 'dataabeg_mtn_awoof_popup_v3';

export default function AwoofPromoPopup() {
  const pathname = usePathname();
  const router = useRouter();
  const [isOpen, setIsOpen] = useState(false);

  useEffect(() => {
    if (!pathname) return;
    // Only display on storefront `/` or customer dashboard pages (never admin, auth, or legal pages)
    const isEligibleRoute = pathname === '/' || pathname === '/dashboard' || pathname === '/dashboard/data';
    if (!isEligibleRoute) return;

    try {
      if (sessionStorage.getItem(DISMISS_KEY) === '1') return;
    } catch {}

    const timer = setTimeout(() => {
      setIsOpen(true);
    }, 1100);

    return () => clearTimeout(timer);
  }, [pathname]);

  const handleClose = () => {
    setIsOpen(false);
    try {
      sessionStorage.setItem(DISMISS_KEY, '1');
    } catch {}
  };

  const handleClaim = () => {
    handleClose();
    if (pathname === '/dashboard/data') {
      return;
    }
    router.push('/dashboard/data');
  };

  if (!isOpen) return null;

  const featuredDeals = [
    {
      size: '500MB',
      validity: '7 Days',
      price: '₦250',
      tag: 'CHEAPEST'
    },
    {
      size: '1.0GB',
      validity: '2 Days',
      price: '₦420',
      tag: 'HOT DEAL',
      highlight: true
    },
    {
      size: '4.0GB',
      validity: '2 Days',
      price: '₦1,100',
      tag: 'MEGA AWOOF'
    }
  ];

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs animate-in fade-in duration-200"
      role="dialog"
      aria-modal="true"
      aria-labelledby="awoof-popup-title"
      onClick={handleClose}
    >
      <div
        className="relative w-full max-w-md overflow-hidden rounded-3xl bg-white shadow-2xl border border-slate-200/80 animate-in zoom-in-95 duration-200"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Top Accent Banner */}
        <div className="relative bg-gradient-to-br from-[#0f172a] via-[#1e1b4b] to-[#312e81] px-6 pt-6 pb-5 text-white">
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close promo popup"
            className="absolute top-4 right-4 w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 text-white/90 flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>

          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-400/20 border border-amber-300/40 text-amber-300 text-[10px] font-extrabold uppercase tracking-wider mb-3">
            <Sparkles className="w-3 h-3" />
            <span>New MTN Awoof Bundles Live</span>
          </div>

          <div className="flex items-center gap-3">
            <div className="shrink-0 p-1 bg-white rounded-2xl shadow-md">
              <NetworkLogo network="MTN" size={44} roundedClassName="rounded-xl" />
            </div>
            <div>
              <h2
                id="awoof-popup-title"
                className="text-xl font-black tracking-tight font-space leading-tight"
              >
                MTN 1GB Awoof Now <span className="text-amber-300">₦420</span>!
              </h2>
              <p className="text-xs text-indigo-100/90 mt-1">
                Verified 2-Day &amp; Weekly MTN bundles live — delivered in 5 seconds.
              </p>
            </div>
          </div>
        </div>

        {/* Deals Grid */}
        <div className="p-6 space-y-5">
          <div className="grid grid-cols-3 gap-2.5">
            {featuredDeals.map((deal) => (
              <div
                key={deal.size + deal.validity}
                className={`rounded-2xl p-3 text-center border transition-all ${
                  deal.highlight
                    ? 'bg-amber-50/90 border-amber-400 ring-2 ring-amber-400/25 shadow-xs'
                    : 'bg-slate-50 border-slate-200/80'
                }`}
              >
                <span
                  className={`inline-block text-[9px] font-extrabold uppercase tracking-wider px-1.5 py-0.5 rounded-full mb-1.5 ${
                    deal.highlight
                      ? 'bg-amber-400 text-slate-950'
                      : 'bg-indigo-100 text-indigo-700'
                  }`}
                >
                  {deal.tag}
                </span>
                <div className="text-base font-black text-slate-900 font-space">{deal.size}</div>
                <div className="text-[10px] font-semibold text-slate-500 flex items-center justify-center gap-0.5 mt-0.5">
                  <Clock className="w-2.5 h-2.5" />
                  <span>{deal.validity}</span>
                </div>
                <div className="text-sm font-black text-[#4f46e5] font-space mt-2">{deal.price}</div>
              </div>
            ))}
          </div>

          <div className="flex items-center gap-2 text-[11px] text-slate-600 bg-emerald-50/70 border border-emerald-200/70 rounded-xl px-3.5 py-2.5">
            <Zap className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>
              Also live: <strong className="text-slate-900">MTN 1GB SME 7-Day (₦440)</strong>, <strong className="text-slate-900">MTN 1.5GB 2-Day (₦650)</strong> &amp; <strong className="text-slate-900">MTN 5GB 2-Day (₦1,300)</strong>!
            </span>
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5">
            <button
              type="button"
              onClick={handleClaim}
              className="flex-1 inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-[#4f46e5] hover:bg-[#4338ca] text-white font-bold text-sm shadow-lg shadow-indigo-600/20 transition-all cursor-pointer"
            >
              <span>Buy MTN Awoof Now</span>
              <ArrowRight className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={handleClose}
              className="px-4 py-3 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-600 font-semibold text-xs transition-colors cursor-pointer"
            >
              Maybe Later
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
