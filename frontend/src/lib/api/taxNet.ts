import { apiFetch } from './client';

export type NetStatus = 'CAPTURED' | 'UNVERIFIED' | 'INVISIBLE';

export interface TaxNetRow {
  id: string;
  type: string;
  status: string;
  name: string;
  rcNumber: string | null;
  hasTin: boolean;
  hasNin: boolean;
  hasBvn: boolean;
  stateOfResidence: string | null;
  sector: string | null;
  netStatus: NetStatus;
  observedInflow: number;
  recordCount: number;
  payeStatus: string;          // REGISTERED | NOT_REGISTERED | UNKNOWN
  payeRegNumber: string | null;
  payeGap: boolean;            // corporate + earning + not PAYE-registered
  providers: string[];
  sourceProvider: string | null;
  providerCount: number;
  /** What the State Tax System said in the latest confirmation run; null if it has not been run. */
  kirs?: { result: string; status: string | null; checkedAt: string } | null;
}

export interface TaxNetReport {
  summary: {
    captured: { count: number; observedInflow: number };
    unverified: { count: number; observedInflow: number };
    invisible: { count: number; observedInflow: number };
    totalTaxpayers: number;
    coveragePct: number;
    payeGap: { count: number; observedInflow: number };
  };
  rows: TaxNetRow[];
  total: number;
  page: number;
  limit: number;
}

export const taxNetApi = {
  report: (params: { status?: NetStatus; type?: string; year?: number; page?: number; limit?: number; payeGap?: boolean } = {}) => {
    const qs = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => { if (v !== undefined && v !== null && v !== '') qs.set(k, String(v)); });
    const q = qs.toString();
    return apiFetch<TaxNetReport>(`/tax-net/report${q ? `?${q}` : ''}`);
  },

  setPaye: (taxpayerId: string, status: 'REGISTERED' | 'NOT_REGISTERED' | 'UNKNOWN', payeRegNumber?: string) =>
    apiFetch(`/paye/taxpayer/${taxpayerId}`, { method: 'POST', body: { status, payeRegNumber } }),

  registerPaye: (taxpayerId: string, extra?: Record<string, unknown>) =>
    apiFetch<{ id: string; payeRegNumber: string | null; pending?: boolean; official: boolean; provider: string }>(`/paye/register/${taxpayerId}`, { method: 'POST', body: extra ? { extra } : {} }),

  autoRegisterPaye: (opts: { ids?: string[]; minInflow?: number; limit?: number } = {}) =>
    apiFetch<{ registered: number; failed: number; firstError: string | null; candidates: number; provider: string }>(`/paye/auto-register`, { method: 'POST', body: opts }),

  register: (id: string, tin?: string, extra?: Record<string, unknown>) =>
    apiFetch<{ id: string; tin: string | null; netStatus: NetStatus; outcome: 'LINKED' | 'REGISTERED' | 'PENDING_APPROVAL' | 'MANUAL_LINK' }>(`/tax-net/register/${id}`, {
      method: 'POST',
      body: { ...(tin ? { tin } : {}), ...(extra ? { extra } : {}) },
    }),

  /** What the Register form needs: the kind of request, what FINDATA holds, and what the tax system still requires. */
  registerPreview: (id: string) => apiFetch<{
    id: string; name: string; kind: 'PAYE' | 'PIT_BUSINESS_NAME' | 'PIT_INDIVIDUAL'; alreadyHasTin: boolean; hasNin: boolean; hasRc: boolean; configured: boolean;
    known: { phone: string | null; email: string | null; address: string | null; stateOfResidence: string | null; businessType: string | null; dateOfBirth: string | null };
    missing: string[];
  }>(`/tax-net/register-preview/${id}`),

  /** The Kano LGAs as the State Tax System numbers them (learned from its registry by 'Confirm all'). */
  kirsLgas: () => apiFetch<{ code: string; name: string }[]>('/tax-net/kirs-lgas'),

  autoRegister: (opts: { ids?: string[]; minInflow?: number; limit?: number } = {}) =>
    apiFetch<{ registered: number; linked: number; pending: number; failed: number; firstError: string | null; candidates: number; assigned: { id: string; tin: string }[] }>('/tax-net/auto-register', {
      method: 'POST',
      body: opts,
    }),

  // ── Confirm every taxpayer against the State Tax System (reads only) ──
  kirsConfirmStart: () => apiFetch<{ runId: string }>('/tax-net/kirs-confirm/start', { method: 'POST' }),
  kirsConfirmStatus: () => apiFetch<{
    configured: boolean; checkedAt: string | null; counts: Record<string, number>; error?: string;
    run: { id: string; status: string; startedAt: string; finishedAt: string | null; expectedRecords: number | null; recordsRead: number; pagesRead: number; error: string | null } | null;
  }>('/tax-net/kirs-confirm/status'),

  // ── The link to the State Tax System: a read-only check ──
  taxSystemStatus: () => apiFetch<{
    configured: boolean; address: string; checkedAt: string;
    health: { ok: boolean; status?: string; environment?: string; version?: string; time?: string; message?: string } | null;
    manifest: { ok: boolean; asOf?: string; message?: string;
      taxpayers?: { records: number; deleted: number; active: number } | null;
      returns?: { records: number; deleted: number; active: number } | null;
      payments?: { records: number; deleted: number; active: number } | null } | null;
  }>('/tax-net/tax-system/status'),

  // ── Hand-over of the unregistered list to the State Tax System ──
  handoverSummary: () => apiFetch<{ pit: number; paye: number; configured: boolean }>('/tax-net/handover/summary'),

  handoverExport: async (kind: 'all' | 'pit' | 'paye' = 'all'): Promise<{ blob: Blob; filename: string }> => {
    const base = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4200/api';
    const token = typeof window !== 'undefined' ? localStorage.getItem('bizdata_staff_token') : null;
    const res = await fetch(`${base}/tax-net/handover/export?kind=${kind}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      let m = `Download failed (${res.status})`;
      try { const d = await res.json(); m = Array.isArray(d.message) ? d.message.join('; ') : d.message || m; } catch { /* keep default */ }
      throw new Error(m);
    }
    const disp = res.headers.get('content-disposition') || '';
    const mm = disp.match(/filename="([^"]+)"/);
    return { blob: await res.blob(), filename: mm?.[1] || 'FINDATA-for-State-Tax-System.xlsx' };
  },

  handoverImport: (file: File, dryRun: boolean) => {
    const fd = new FormData();
    fd.append('file', file);
    return apiFetch<{ rows: number; tinsLinked: number; payeSet: number; skipped: number; failed: number; errors: string[]; dryRun: boolean }>(
      `/tax-net/handover/import?dryRun=${dryRun ? 'true' : 'false'}`, { method: 'POST', body: fd });
  },

  handoverPush: (kind: 'all' | 'pit' | 'paye', limit: number) =>
    apiFetch<{
      pit: { candidates: number; linked: number; registered: number; pending: number; failed: number };
      paye: { candidates: number; linked: number; registered: number; pending: number; failed: number };
      firstError: string | null;
    }>('/tax-net/handover/push', { method: 'POST', body: { kind, limit } }),
};
