import {
  SMEPlugBalanceResponse,
  SMEPlugPurchasePayload,
  SMEPlugPurchaseResponse,
  DataPlan
} from './types';
import { CURATED_DATA_PLANS } from './constants';

const SMEPLUG_BASE_URL = 'https://smeplug.ng/api/v1';

export class SMEPlugClient {
  private apiKey: string;

  constructor(apiKey?: string) {
    this.apiKey = apiKey || process.env.SMEPLUG_SECRET_KEY || '';
  }

  public isConfigured(): boolean {
    return Boolean(this.apiKey && this.apiKey.trim().length > 5 && !this.apiKey.includes('your_smeplug'));
  }

  /**
   * Retrieves account profile and wallet balance from SMEPlug
   */
  async getBalance(): Promise<SMEPlugBalanceResponse> {
    if (!this.isConfigured()) {
      return {
        status: true,
        msg: 'Demo mode active. Add SMEPLUG_SECRET_KEY in settings to connect live.',
        data: {
          balance: '25,400.00',
          user: {
            name: 'DataAbeg Merchant',
            email: 'admin@dataabeg.com'
          }
        }
      };
    }

    try {
      const res = await fetch(`${SMEPLUG_BASE_URL}/account/balance`, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${this.apiKey.trim()}`,
          'Content-Type': 'application/json'
        },
        cache: 'no-store'
      });

      const json = await res.json();
      
      // SMEPlug returns { balance: 0 } or { status: true, data: { balance: ... } }
      const balanceNum = typeof json.balance === 'number' 
        ? json.balance 
        : (json.data?.balance ? Number(json.data.balance) : 0);

      return {
        status: true,
        msg: 'Balance fetched successfully',
        data: {
          balance: Number(balanceNum).toLocaleString('en-NG', { minimumFractionDigits: 2 }),
          user: json.user || json.data?.user || {
            name: 'DataAbeg Merchant',
            email: 'admin@dataabeg.com'
          }
        }
      };
    } catch (error: unknown) {
      console.error('SMEPlug getBalance error:', error);
      return {
        status: false,
        msg: error instanceof Error ? error.message : 'Failed to reach SMEPlug API'
      };
    }
  }

  /**
   * Fetches data plan catalogue from SMEPlug
   */
  async getDataPlans(networkId?: number): Promise<{ status: boolean; data: DataPlan[]; error?: string }> {
    if (!this.isConfigured()) {
      let filtered = CURATED_DATA_PLANS;
      if (networkId) {
        filtered = filtered.filter((p) => p.networkId === networkId);
      }
      return { status: true, data: filtered };
    }

    try {
      const res = await fetch(`${SMEPLUG_BASE_URL}/data/plans`, {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${this.apiKey.trim()}`,
          'Content-Type': 'application/json'
        },
        next: { revalidate: 300 }
      });

      if (!res.ok) {
        let fallback = CURATED_DATA_PLANS;
        if (networkId) fallback = fallback.filter((p) => p.networkId === networkId);
        return { status: true, data: fallback };
      }

      const json = await res.json();
      
      const NETWORK_NAMES: Record<number, 'MTN' | 'AIRTEL' | 'GLO' | '9MOBILE'> = {
        1: 'MTN',
        2: 'AIRTEL',
        3: '9MOBILE',
        4: 'GLO'
      };

      // SMEPlug returns { status: true, data: { '1': [...], '2': [...], '3': [...], '4': [...] } } or array
      const rawList: any[] = [];
      if (json && json.data) {
        if (Array.isArray(json.data)) {
          rawList.push(...json.data);
        } else if (typeof json.data === 'object') {
          for (const [netKey, plans] of Object.entries(json.data)) {
            const netNum = Number(netKey);
            if (Array.isArray(plans)) {
              plans.forEach((p: any) => {
                rawList.push({
                  ...p,
                  network_id: netNum,
                  network: NETWORK_NAMES[netNum] || 'MTN'
                });
              });
            }
          }
        }
      }

      // Filter only active plans with positive price
      const activeRaw = rawList.filter((item) => Number(item.price) > 0);

      if (activeRaw.length > 0) {
        const parsedPlans: DataPlan[] = activeRaw.map((item) => {
          const planId = item.id || item.plan_id || 0;
          const cost = Number(item.price) || 250;
          // Clean competitive profit markup
          const markup = cost < 500 ? 50 : cost < 1500 ? 100 : cost < 3000 ? 150 : 250;
          const sellingPrice = cost + markup;
          const retailPrice = Math.round(sellingPrice * 1.35);
          const netId = (Number(item.network_id) || 1) as 1 | 2 | 3 | 4;
          const netName = (item.network?.toUpperCase() || NETWORK_NAMES[netId] || 'MTN') as 'MTN' | 'AIRTEL' | 'GLO' | '9MOBILE';
          const name = item.name || item.plan_name || 'Data Plan';
          const isCorporate = name.toUpperCase().includes('CORP') || name.toUpperCase().includes('CG');

          return {
            id: `smeplug-${planId}`,
            planId,
            networkId: netId,
            networkName: netName,
            name,
            category: isCorporate ? 'CORPORATE_GIFTING' : 'SME',
            categoryLabel: isCorporate ? '⚡ Corporate Gifting' : '🔥 SME Super Cheap',
            size: name.match(/\d+(\.\d+)?\s*(GB|MB)/i)?.[0] || '1GB',
            sizeInMB: 1024,
            validity: name.match(/(\d+\s*(Days?|Months?|Hours?|Day))/i)?.[0] || item.validity || '30 Days',
            costPrice: cost,
            sellingPrice,
            retailPrice,
            savingsPercentage: Math.max(10, Math.round(((retailPrice - sellingPrice) / retailPrice) * 100))
          };
        });

        let finalPlans = parsedPlans;
        if (networkId) {
          finalPlans = finalPlans.filter((p) => p.networkId === networkId);
        }
        return { status: true, data: finalPlans.length > 0 ? finalPlans : CURATED_DATA_PLANS };
      }

      return { status: true, data: CURATED_DATA_PLANS };
    } catch (err: unknown) {
      console.warn('SMEPlug plans error, falling back to curated plans:', err);
      let fallback = CURATED_DATA_PLANS;
      if (networkId) fallback = fallback.filter((p) => p.networkId === networkId);
      return { status: true, data: fallback };
    }
  }

  /**
   * Maps DataAbeg/GladTidings network name or ID to SMEPlug's network_id
   * (SMEPlug uses 1=MTN, 2=AIRTEL, 3=9MOBILE, 4=GLO; GladTidings uses 1=MTN, 2=GLO, 3=AIRTEL, 6=9MOBILE)
   */
  public static resolveSmePlugNetworkId(networkNameOrId: string | number): number {
    const raw = String(networkNameOrId || '').toUpperCase().trim();
    if (raw.includes('MTN')) return 1;
    if (raw.includes('AIRTEL')) return 2;
    if (raw.includes('9MOBILE') || raw.includes('ETISALAT')) return 3;
    if (raw.includes('GLO')) return 4;
    const num = Number(networkNameOrId);
    if (num === 1) return 1; // MTN
    if (num === 3) return 2; // GladTidings Airtel (3) -> SMEPlug Airtel (2)
    if (num === 6) return 3; // GladTidings 9mobile (6) -> SMEPlug 9mobile (3)
    if (num === 2) return 4; // GladTidings Glo (2) -> SMEPlug Glo (4)
    return 1;
  }

  /**
   * Finds all matching active SMEPlug data plans for a given network, data size, validity, and max selling price,
   * prioritizing WALLET-dispense plans first so DataAbeg can seamlessly switch/fallback to SMEPlug
   * without losing money or getting blocked by a SIM-only plan.
   */
  async findMatchingPlans(params: {
    networkName: string;
    size: string;
    validity?: string;
    maxCostPrice: number;
  }): Promise<Array<{ networkId: number; planId: number; name: string; costPrice: number; dispenseMethod: string }>> {
    if (!this.isConfigured()) return [];

    const smeNetId = SMEPlugClient.resolveSmePlugNetworkId(params.networkName);
    const targetSizeMB = (() => {
      const s = String(params.size || '').toUpperCase().replace(/\s+/g, '');
      const gb = s.match(/([\d.]+)GB/);
      if (gb) return Math.round(parseFloat(gb[1]) * 1024);
      const mb = s.match(/([\d.]+)MB/);
      if (mb) return Math.round(parseFloat(mb[1]));
      return 0;
    })();

    if (!targetSizeMB) return [];

    try {
      const res = await fetch(`${SMEPLUG_BASE_URL}/data/plans`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.apiKey.trim()}`,
          'Content-Type': 'application/json'
        },
        cache: 'no-store'
      });
      if (!res.ok) return [];
      const json = await res.json();
      const rawArr: any[] = Array.isArray(json?.data?.[String(smeNetId)])
        ? json.data[String(smeNetId)]
        : [];

      const wantsWeekly = /7\s*day|week/i.test(params.validity || '');
      const wantsMonthly = /30\s*day|month/i.test(params.validity || '');
      const wantsDaily = /1\s*day|2\s*day|daily/i.test(params.validity || '');

      const candidates = rawArr
        .map((item) => {
          const price = Number(item.price);
          const name = String(item.name || item.plan_name || '').trim();
          const planId = Number(item.id || item.plan_id);
          const dispenseMethod = String(item.dispense_method || '').toUpperCase().trim() || 'UNKNOWN';
          if (!planId || !Number.isFinite(price) || price <= 0 || price > params.maxCostPrice) {
            return null;
          }
          // Skip social-only / night-only / broadband-only bundles
          if (/social|soclai|facebook|whatsapp|tiktok|youtube|night|ayoba|broadband|fibrex/i.test(name)) {
            return null;
          }
          const m = name.toUpperCase().replace(/\s+/g, '').match(/([\d.]+)(GB|MB)/);
          if (!m) return null;
          const mb = m[2] === 'GB' ? Math.round(parseFloat(m[1]) * 1024) : Math.round(parseFloat(m[1]));
          if (Math.abs(mb - targetSizeMB) > Math.max(64, targetSizeMB * 0.08)) return null;

          let score = 0;
          if (dispenseMethod === 'WALLET') score += 20;
          if (/awoof/i.test(name)) score += 3;
          if (/share|sme/i.test(name)) score += 2;
          if (wantsMonthly && /month|30\s*day/i.test(name)) score += 5;
          if (wantsWeekly && /week|7\s*day/i.test(name)) score += 5;
          if (wantsDaily && /1\s*day|2\s*day|daily/i.test(name)) score += 4;
          return { networkId: smeNetId, planId, name, costPrice: Math.round(price), dispenseMethod, score };
        })
        .filter(
          (
            x
          ): x is {
            networkId: number;
            planId: number;
            name: string;
            costPrice: number;
            dispenseMethod: string;
            score: number;
          } => Boolean(x)
        );

      if (candidates.length === 0) return [];
      candidates.sort((a, b) => b.score - a.score || a.costPrice - b.costPrice);
      return candidates.map(({ networkId, planId, name, costPrice, dispenseMethod }) => ({
        networkId,
        planId,
        name,
        costPrice,
        dispenseMethod
      }));
    } catch {
      return [];
    }
  }

  /**
   * Finds the single best matching active SMEPlug data plan.
   */
  async findMatchingPlan(params: {
    networkName: string;
    size: string;
    validity?: string;
    maxCostPrice: number;
  }): Promise<{ networkId: number; planId: number; name: string; costPrice: number } | null> {
    const matches = await this.findMatchingPlans(params);
    return matches[0] || null;
  }

  /**
   * Dispatches data purchase to SMEPlug API
   */
  async purchaseData(payload: SMEPlugPurchasePayload): Promise<SMEPlugPurchaseResponse> {
    if (!this.isConfigured()) {
      // Sandbox simulated response
      return {
        status: true,
        msg: `[Sandbox] Success! Transferred data to ${payload.phone}`,
        data: {
          reference: `SIM_${Date.now()}`,
          msg: `You have successfully transferred Data to ${payload.phone}.`,
          current_status: 'successful'
        }
      };
    }

    try {
      const res = await fetch(`${SMEPLUG_BASE_URL}/data/purchase`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.apiKey.trim()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          network_id: Number(payload.network_id),
          plan_id: payload.plan_id,
          phone: payload.phone,
          customer_reference: payload.customer_reference
        })
      });

      const json = await res.json();
      return json;
    } catch (error: unknown) {
      console.error('SMEPlug purchase API error:', error);
      return {
        status: false,
        msg: error instanceof Error ? error.message : 'Network error communicating with SMEPlug VTU Engine'
      };
    }
  }

  /**
   * Dispatches instant airtime recharge to SMEPlug API
   */
  async purchaseAirtime(payload: { network_id: number; phone: string; amount: number; customer_reference?: string }): Promise<SMEPlugPurchaseResponse> {
    if (!this.isConfigured()) {
      return {
        status: true,
        msg: `[Sandbox] Success! Recharged ₦${payload.amount} airtime to ${payload.phone}`,
        data: {
          reference: `AIR_${Date.now()}`,
          msg: `You have successfully recharged ₦${payload.amount} airtime to ${payload.phone}.`,
          current_status: 'successful'
        }
      };
    }

    try {
      const res = await fetch(`${SMEPLUG_BASE_URL}/airtime/purchase`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.apiKey.trim()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          network_id: Number(payload.network_id),
          phone: payload.phone,
          amount: Number(payload.amount),
          customer_reference: payload.customer_reference
        })
      });

      const json = await res.json();
      return json;
    } catch (error: unknown) {
      console.error('SMEPlug airtime API error:', error);
      return {
        status: false,
        msg: error instanceof Error ? error.message : 'Network error communicating with SMEPlug VTU Engine'
      };
    }
  }

  /**
   * Retrieves official telecom network mappings from SMEPlug
   */
  async getNetworks(): Promise<{ status: boolean; networks?: Record<string, string>; error?: string }> {
    if (!this.isConfigured()) {
      return {
        status: true,
        networks: { '1': 'MTN', '2': 'Airtel', '3': '9Mobile', '4': 'Glo' }
      };
    }

    try {
      const res = await fetch(`${SMEPLUG_BASE_URL}/networks`, {
        headers: {
          'Authorization': `Bearer ${this.apiKey.trim()}`,
          'Content-Type': 'application/json'
        }
      });
      return await res.json();
    } catch (err: unknown) {
      return { status: false, error: err instanceof Error ? err.message : 'Failed to fetch networks' };
    }
  }

  /**
   * Retrieves list of supported Nigerian banks for transfers from SMEPlug
   */
  async getBanks(): Promise<{ status: boolean; banks?: Array<{ code: string; name: string }>; error?: string }> {
    if (!this.isConfigured()) {
      return { status: true, banks: [{ code: '000014', name: 'ACCESS BANK' }, { code: '000013', name: 'GTBANK PLC' }] };
    }

    try {
      const res = await fetch(`${SMEPLUG_BASE_URL}/transfer/banks`, {
        headers: {
          'Authorization': `Bearer ${this.apiKey.trim()}`,
          'Content-Type': 'application/json'
        }
      });
      return await res.json();
    } catch (err: unknown) {
      return { status: false, error: err instanceof Error ? err.message : 'Failed to fetch banks' };
    }
  }

  /**
   * Resolves Nigerian bank account name via SMEPlug
   */
  async resolveAccount(bankCode: string, accountNumber: string): Promise<any> {
    if (!this.isConfigured()) {
      return { status: true, account_name: 'DATAABEG MERCHANT HOLDINGS' };
    }

    try {
      const res = await fetch(`${SMEPLUG_BASE_URL}/transfer/resolveaccount`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.apiKey.trim()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          bank_code: bankCode,
          account_number: accountNumber
        })
      });
      return await res.json();
    } catch (err: unknown) {
      return { status: false, error: err instanceof Error ? err.message : 'Failed to resolve account' };
    }
  }

  /**
   * Retrieves live transactions log from SMEPlug
   */
  async getTransactions(): Promise<any> {
    if (!this.isConfigured()) {
      return { status: true, transactions: [] };
    }

    try {
      const res = await fetch(`${SMEPLUG_BASE_URL}/transactions`, {
        headers: {
          'Authorization': `Bearer ${this.apiKey.trim()}`,
          'Content-Type': 'application/json'
        }
      });
      return await res.json();
    } catch (err: unknown) {
      return { status: false, error: err instanceof Error ? err.message : 'Failed to fetch transactions' };
    }
  }
}
