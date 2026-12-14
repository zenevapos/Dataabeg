'use client';

import { useEffect, useMemo, useState } from 'react';
import { CURATED_DATA_PLANS } from './constants';
import { DataPlan } from './types';
import { AdminSettings, subscribeToAdminSettings } from './firebaseDb';

export function applyCustomPlanPrices(
  plans: DataPlan[],
  customPrices?: Record<string, number> | null,
  customCostPrices?: Record<string, number> | null,
  customPlans?: DataPlan[] | null,
  disabledPlanIds?: string[] | null,
  options?: { includeDisabled?: boolean }
): DataPlan[] {
  const mergedBase: DataPlan[] = [...plans];
  const existingIds = new Set(mergedBase.map((p) => String(p.id)));
  if (Array.isArray(customPlans)) {
    for (const cp of customPlans) {
      if (cp && cp.id && !existingIds.has(String(cp.id))) {
        mergedBase.push(cp);
        existingIds.add(String(cp.id));
      }
    }
  }

  const disabledSet = new Set(Array.isArray(disabledPlanIds) ? disabledPlanIds.map(String) : []);
  const visiblePlans = options?.includeDisabled
    ? mergedBase
    : mergedBase.filter((p) => !disabledSet.has(String(p.id)));

  if (!customPrices && !customCostPrices) return visiblePlans;

  return visiblePlans.map((plan) => {
    const key = String(plan.id);
    const overrideSelling = customPrices?.[key];
    const overrideCost = customCostPrices?.[key];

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

    const retailPrice =
      plan.retailPrice && plan.retailPrice > sellingPrice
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

export function useLiveDataPlans(
  basePlans: DataPlan[] = CURATED_DATA_PLANS,
  options?: { includeDisabled?: boolean }
) {
  const [customPrices, setCustomPrices] = useState<Record<string, number>>({});
  const [customCostPrices, setCustomCostPrices] = useState<Record<string, number>>({});
  const [customPlans, setCustomPlans] = useState<DataPlan[]>([]);
  const [disabledPlanIds, setDisabledPlanIds] = useState<string[]>([]);
  const [isLoaded, setIsLoaded] = useState(false);

  useEffect(() => {
    const unsub = subscribeToAdminSettings((settings: AdminSettings) => {
      setCustomPrices(settings.customPrices || {});
      setCustomCostPrices(settings.customCostPrices || {});
      setCustomPlans(Array.isArray(settings.customPlans) ? settings.customPlans : []);
      setDisabledPlanIds(Array.isArray(settings.disabledPlanIds) ? settings.disabledPlanIds : []);
      setIsLoaded(true);
    });
    return () => unsub();
  }, []);

  const includeDisabled = Boolean(options?.includeDisabled);
  const plans = useMemo(
    () =>
      applyCustomPlanPrices(
        basePlans,
        customPrices,
        customCostPrices,
        customPlans,
        disabledPlanIds,
        { includeDisabled }
      ),
    [basePlans, customPrices, customCostPrices, customPlans, disabledPlanIds, includeDisabled]
  );

  return { plans, customPrices, customCostPrices, customPlans, disabledPlanIds, isLoaded };
}
