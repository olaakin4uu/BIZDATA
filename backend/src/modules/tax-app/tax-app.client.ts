import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';

/**
 * The State Tax Administration System is the ONLY place a TIN or PAYE number can
 * come from. BIZDATA never makes one up: it asks the tax system whether the
 * taxpayer exists, links to the real TIN if so, and otherwise asks the tax
 * system to register them through its own registration process.
 *
 * Configured by env:
 *   TAX_APP_BASE_URL  e.g. https://<tax-system-host>/api/partner/v1
 *   TAX_APP_API_KEY   key issued to FINDATA (sent as x-api-key)
 *
 * Fail-closed: if the tax system is not configured, or a call fails, nothing is
 * registered and nothing is written in BIZDATA. There is no fallback number.
 *
 * Contract: docs/INTEGRATION-TAX-SYSTEM.md (§C.18.1 lookup, §C.8.3 PAYE) and
 * docs/INTEGRATION-TAX-REGISTRATION.md (individual / business-name registration).
 */

export interface TaxAppLookupQuery { nin?: string | null; rcNumber?: string | null }
export interface TaxAppLookupResult {
  found: boolean;
  tin?: string;
  taxpayerId?: string;
  status?: string;
}

export interface TaxAppRegisterTaxpayerInput {
  /** INDIVIDUAL or BUSINESS_NAME (sole trader / partnership), for personal income tax. */
  registrationType: 'INDIVIDUAL' | 'BUSINESS_NAME';
  firstName?: string | null; middleName?: string | null; lastName?: string | null;
  dateOfBirth?: string | null;
  businessName?: string | null;
  nin?: string | null;
  rcNumber?: string | null;
  phone?: string | null; email?: string | null; address?: string | null;
  stateOfResidence?: string | null;
  sector?: string | null; businessType?: string | null;
  sourceCaseId: string;
}
export interface TaxAppRegisterTaxpayerResult {
  /** REGISTERED = real TIN issued now; PENDING_APPROVAL = tax system officer must approve first. */
  status: 'REGISTERED' | 'PENDING_APPROVAL';
  tin?: string;
  taxpayerId?: string;
  registeredAt?: string;
  /** true when the tax system found the person was already registered and returned the existing TIN. */
  alreadyRegistered?: boolean;
}

export interface TaxAppRegisterPayeInput {
  businessName: string | null; rcNumber: string | null; tin: string | null; sourceCaseId: string;
}
export interface TaxAppRegisterPayeResult { payeRegNumber: string; employerId?: string }

/** Shape FINDATA keeps for a taxpayer, as far as registration needs it. */
export interface RegistrableTaxpayer {
  id: string; type: string;
  firstName: string | null; middleName: string | null; lastName: string | null;
  dateOfBirth: Date | null; businessName: string | null; cacRcNumber: string | null;
  phone: string | null; email: string | null; address: string | null;
  stateOfResidence: string | null; sector: string | null; businessType: string | null;
}

/** One place that decides what FINDATA tells the tax system about a taxpayer (BVN is never sent). */
export function toRegistrationInput(tp: RegistrableTaxpayer, nin: string | null): TaxAppRegisterTaxpayerInput {
  return {
    registrationType: tp.type === 'INDIVIDUAL' ? 'INDIVIDUAL' : 'BUSINESS_NAME',
    firstName: tp.firstName, middleName: tp.middleName, lastName: tp.lastName,
    dateOfBirth: tp.dateOfBirth ? tp.dateOfBirth.toISOString().slice(0, 10) : null,
    businessName: tp.businessName,
    nin, rcNumber: tp.cacRcNumber,
    phone: tp.phone, email: tp.email, address: tp.address,
    stateOfResidence: tp.stateOfResidence,
    sector: tp.sector, businessType: tp.businessType,
    sourceCaseId: tp.id,
  };
}

export interface TaxAppBulkLookupItem { ref: string; nin?: string | null; rcNumber?: string | null }
export interface TaxAppBulkLookupResult { ref: string; found: boolean; tin?: string; taxpayerId?: string }
export interface TaxAppBulkRegisterResult {
  ref: string;
  /** REGISTERED / ALREADY_REGISTERED carry a real TIN; PENDING_APPROVAL waits for an officer; ERROR failed. */
  status: 'REGISTERED' | 'ALREADY_REGISTERED' | 'PENDING_APPROVAL' | 'ERROR';
  tin?: string; taxpayerId?: string; error?: string;
}
export interface TaxAppBulkPayeResult { ref: string; ok: boolean; payeRegNumber?: string; employerId?: string; error?: string }

@Injectable()
export class TaxAppClient {
  private readonly logger = new Logger(TaxAppClient.name);
  private static readonly TIMEOUT_MS = 20_000;

  private get baseUrl() { return (process.env.TAX_APP_BASE_URL || '').replace(/\/$/, ''); }
  private get apiKey() { return process.env.TAX_APP_API_KEY || ''; }

  isConfigured(): boolean { return !!(this.baseUrl && this.apiKey); }

  /** Throws a clear 503 when the link to the tax system is not set up. */
  assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException(
        'The State Tax System is not connected (TAX_APP_BASE_URL / TAX_APP_API_KEY are not set). ' +
        'Registration needs the tax system; FINDATA does not issue its own numbers.',
      );
    }
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; data: any }> {
    this.assertConfigured();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TaxAppClient.TIMEOUT_MS);
    try {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          ...(method === 'POST' ? { 'Idempotency-Key': randomUUID() } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const data: any = await res.json().catch(() => ({}));
      return { status: res.status, data };
    } catch (e: any) {
      this.logger.warn(`Tax system call ${method} ${path} failed: ${e?.message}`);
      throw new ServiceUnavailableException('The State Tax System did not respond. Nothing was registered; try again later.');
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Is this person/business already in the tax system? A clean "not found" is a
   * real answer (→ register). Anything else (error, timeout) throws, so a failed
   * lookup is never mistaken for "not registered".
   */
  async lookup(q: TaxAppLookupQuery): Promise<TaxAppLookupResult> {
    const qs = new URLSearchParams();
    if (q.nin) qs.set('nin', q.nin); else if (q.rcNumber) qs.set('rcNumber', q.rcNumber);
    if (![...qs.keys()].length) throw new ServiceUnavailableException('Nothing to look up: the taxpayer has no NIN or RC number.');
    const { status, data } = await this.call('GET', `/identity/resolve?${qs.toString()}`);
    if (status >= 200 && status < 300) {
      if (data?.matched === false) return { found: false };
      if (data?.matched === true && data?.tin) {
        return { found: true, tin: String(data.tin), taxpayerId: data.taxpayerId, status: data.status };
      }
      throw new ServiceUnavailableException('The State Tax System returned an unreadable lookup answer.');
    }
    throw new ServiceUnavailableException(`The State Tax System lookup failed (HTTP ${status}). Nothing was registered.`);
  }

  /** Register an individual / business name for personal income tax. */
  async registerTaxpayer(input: TaxAppRegisterTaxpayerInput): Promise<TaxAppRegisterTaxpayerResult> {
    const { status, data } = await this.call('POST', '/taxpayers/registrations', {
      ...input, taxType: 'PIT', sourceSystem: 'FINDATA',
    });
    // 409 = already registered: the tax system returns the existing record so we link, not duplicate.
    if (status === 409 && data?.tin) {
      return { status: 'REGISTERED', tin: String(data.tin), taxpayerId: data.taxpayerId, alreadyRegistered: true };
    }
    if (status < 200 || status >= 300) {
      throw new ServiceUnavailableException(`The State Tax System refused the registration (HTTP ${status}${data?.error?.message ? `: ${data.error.message}` : ''}).`);
    }
    if (data?.status === 'PENDING_APPROVAL') return { status: 'PENDING_APPROVAL', taxpayerId: data.taxpayerId };
    if (!data?.tin) throw new ServiceUnavailableException('The State Tax System did not return a TIN.');
    return { status: 'REGISTERED', tin: String(data.tin), taxpayerId: data.taxpayerId, registeredAt: data.registeredAt };
  }

  /** Register a limited liability company as a PAYE employer (staff PAYE). */
  async registerPaye(input: TaxAppRegisterPayeInput): Promise<TaxAppRegisterPayeResult> {
    const { status, data } = await this.call('POST', '/paye/registrations', {
      businessName: input.businessName, rcNumber: input.rcNumber, tin: input.tin,
      sourceSystem: 'FINDATA', sourceCaseId: input.sourceCaseId,
    });
    if (status < 200 || status >= 300) {
      throw new ServiceUnavailableException(`The State Tax System refused the PAYE registration (HTTP ${status}${data?.error?.message ? `: ${data.error.message}` : ''}).`);
    }
    const payeRegNumber = data?.payeRegNumber ?? data?.payeNumber;
    if (!payeRegNumber) throw new ServiceUnavailableException('The State Tax System did not return a PAYE number.');
    return { payeRegNumber: String(payeRegNumber), employerId: data?.employerId };
  }

  // ── Bulk calls (up to BULK_MAX items per request) ──────────────────────────
  static readonly BULK_MAX = 500;

  private async bulk(path: string, items: unknown[]): Promise<any[]> {
    const { status, data } = await this.call('POST', path, { items });
    if (status < 200 || status >= 300) {
      throw new ServiceUnavailableException(`The State Tax System refused the batch (HTTP ${status}${data?.error?.message ? `: ${data.error.message}` : ''}). Nothing in it was applied.`);
    }
    if (!Array.isArray(data?.results)) throw new ServiceUnavailableException('The State Tax System returned an unreadable batch answer.');
    return data.results;
  }

  /** Which of these are already in the tax system? Anything not answered is simply absent from the map (never "not found"). */
  async lookupBulk(items: TaxAppBulkLookupItem[]): Promise<Map<string, TaxAppBulkLookupResult>> {
    const out = new Map<string, TaxAppBulkLookupResult>();
    const results = await this.bulk('/identity/resolve/bulk', items);
    for (const r of results) {
      if (!r?.ref) continue;
      if (r.matched === true && r.tin) out.set(String(r.ref), { ref: String(r.ref), found: true, tin: String(r.tin), taxpayerId: r.taxpayerId });
      else if (r.matched === false) out.set(String(r.ref), { ref: String(r.ref), found: false });
    }
    return out;
  }

  /** Register a batch for personal income tax. Answers are matched back by `sourceCaseId`. */
  async registerTaxpayersBulk(items: TaxAppRegisterTaxpayerInput[]): Promise<Map<string, TaxAppBulkRegisterResult>> {
    const out = new Map<string, TaxAppBulkRegisterResult>();
    const results = await this.bulk('/taxpayers/registrations/bulk', items.map((i) => ({ ...i, taxType: 'PIT', sourceSystem: 'FINDATA' })));
    for (const r of results) {
      const ref = String(r?.sourceCaseId ?? r?.ref ?? '');
      if (!ref) continue;
      const st = String(r.status ?? '').toUpperCase();
      if ((st === 'REGISTERED' || st === 'ALREADY_REGISTERED') && r.tin) out.set(ref, { ref, status: st as any, tin: String(r.tin), taxpayerId: r.taxpayerId });
      else if (st === 'PENDING_APPROVAL') out.set(ref, { ref, status: 'PENDING_APPROVAL', taxpayerId: r.taxpayerId });
      else out.set(ref, { ref, status: 'ERROR', error: r?.error?.message ?? r?.error ?? 'not registered' });
    }
    return out;
  }

  /** Register a batch of companies as PAYE employers. */
  async registerPayeBulk(items: TaxAppRegisterPayeInput[]): Promise<Map<string, TaxAppBulkPayeResult>> {
    const out = new Map<string, TaxAppBulkPayeResult>();
    const results = await this.bulk('/paye/registrations/bulk', items.map((i) => ({ ...i, sourceSystem: 'FINDATA' })));
    for (const r of results) {
      const ref = String(r?.sourceCaseId ?? r?.ref ?? '');
      if (!ref) continue;
      const num = r.payeRegNumber ?? r.payeNumber;
      if (num) out.set(ref, { ref, ok: true, payeRegNumber: String(num), employerId: r.employerId });
      else out.set(ref, { ref, ok: false, error: r?.error?.message ?? r?.error ?? 'not registered' });
    }
    return out;
  }
}
