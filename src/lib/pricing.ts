'use client';

import { useEffect, useMemo, useState } from 'react';
import { CURATED_DATA_PLANS } from './constants';
import { DataPlan } from './types';
import { AdminSettings, subscribeToAdminSettings } from './firebaseDb';

export function applyCustomPlanPrices(
  plans: DataPlan[],
  customPrices?: Record<string, number> | null,
  customCostPrices?: Record<string, number> | null
): DataPlan[] {
  if (!customPrices && !customCostPrices) return plans;

  return plans.map((plan) => {
    const overrideSelling = customPrices?.[plan.id];
    const overrideCost = customCostPrices?.[plan.id];

    const sellingPrice =
      typeof overrideSelling === 'number' && Number.isFinite(overrideSelling) && overrideSelling > 0
        ? Math.round(overrideSelling)
        : plan.sellingPrice;

    const costPrice =
      typeof overrideCost === 'number' && Number.isFinite(overrideCost) && overrideCost > 0
        ? Math.round(overrideCost)
        : plan.costPrice;

    if (sellingPrice === plan.sellingPrice && costPrice === plan.costPrice) {
      return plan;
    }

    const retailPrice = plan.retailPrice && plan.retailPrice > sellingPrice
      ? plan.retailPrice
      : Math.round(sellingPrice * 1.4);
    const savingsPercentage =
      retailPrice > 0
        ? Math.max(0, Math.round(((retailPrice - sellingPrice) / retailPrice) * 100))
        : plan.savingsPercentage;

    return {
      ...plan,
      costPrice,
      sellingPrice,
      retailPrice,
      savingsPercentage
    };
  });
}

export function useLiveDataPlans(basePlans: DataPlan[] = CURATED_DATA_PLANS) {
  const [customPrices, setCustomPrices] = useState<Record<string, number>>({});
  const [customCostPrices, setCustomCostPrices] = useState<Record<string, number>>({});
  const [isLoaded, setIsLoaded] = useState(false);

  useEffect(() => {
    const unsub = subscribeToAdminSettings((settings: AdminSettings) => {
      setCustomPrices(settings.customPrices || {});
      setCustomCostPrices(settings.customCostPrices || {});
      setIsLoaded(true);
    });
    return () => unsub();
  }, []);

  const plans = useMemo(
    () => applyCustomPlanPrices(basePlans, customPrices, customCostPrices),
    [basePlans, customPrices, customCostPrices]
  );

  return { plans, customPrices, customCostPrices, isLoaded };
}
