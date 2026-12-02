import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'crypto';

/**
 * The State Tax Administration System is the ONLY place a TIN or PAYE number can
 * come from. BIZDATA never makes one up: it asks the tax system whether the
 * taxpayer exists, links to the real TIN if so, and otherwise asks the tax
 * system to register them through its own registration process.
 *
 * Configured by env:
 *   TAX_APP_BASE_URL       e.g. https://<tax-system-host>/api/partner/v1
 * and ONE of the two ways of signing in:
 *   TAX_APP_CLIENT_ID + TAX_APP_CLIENT_SECRET   OAuth 2.0 client credentials (what the eeziTax partner API uses):
 *                          a one-hour bearer token from {BASE}/oauth/token, asked for with the scope each call needs
 *                          (taxpayers.read for lookups, registrations.write for registrations)
 *   TAX_APP_API_KEY        a static key, sent as x-api-key
 * The client id and secret win when both are set.
 *
 * Fail-closed: if the tax system is not configured, or a call fails, nothing is
 * registered and nothing is written in BIZDATA. There is no fallback number.
 *
 * Contract: docs/INTEGRATION-TAX-SYSTEM.md (§C.18.1 lookup, §C.8.3 PAYE) and
 * docs/INTEGRATION-TAX-REGISTRATION.md (individual / business-name registration).
 */

/** A taxpayer as the State Tax System documents it (GET /taxpayers). A deleted record may carry only id, tin, deleted and updatedAt. */
export interface TaxAppTaxpayer {
  id: string;
  tin?: string | null; nin?: string | null; rcNumber?: string | null; cacNumber?: string | null;
  type?: 'INDIVIDUAL' | 'CORPORATE';
  legalForm?: string | null;
  status?: 'ACTIVE' | 'DORMANT' | 'DEREGISTERED' | 'SUSPENDED';
  fullName?: string | null; firstName?: string | null; middleName?: string | null; lastName?: string | null; businessName?: string | null;
  dateOfBirth?: string | null; dateOfIncorporation?: string | null; registrationDate?: string | null;
  lgaCode?: string | null; lgaName?: string | null; wardCode?: string | null; taxOffice?: string | null;
  sector?: string | null; isEmployer?: boolean | null;
  email?: string | null; phone?: string | null; address?: string | null; stateOfResidence?: string | null;
  previousTins?: string[] | null; jtbTin?: string | null; mergedIntoId?: string | null;
  ceasedAt?: string | null; ceasedReason?: string | null;
  deleted: boolean;
  updatedAt: string;
}
export interface TaxAppTaxpayerPage {
  data: TaxAppTaxpayer[];
  meta: { count: number; nextCursor: string | null; hasMore: boolean; asOf?: string };
}
/** The filters the documentation lists for GET /taxpayers, and no others. */
export interface TaxAppTaxpayerQuery {
  /** Strictly greater than; ISO-8601, e.g. 2026-07-23T04:30:00.123456Z. */
  updatedSince?: string;
  /** Inclusive upper bound. */
  updatedUntil?: string;
  /** The tax system's default is 100; its maximum is not published, so none is assumed. */
  limit?: number;
  /** meta.nextCursor from the previous page, unchanged. */
  cursor?: string;
  type?: 'INDIVIDUAL' | 'CORPORATE';
  status?: 'ACTIVE' | 'DORMANT' | 'DEREGISTERED' | 'SUSPENDED';
  /** Kano LGA code. */
  lga?: number;
}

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

  /**
   * The calls the State Tax System has PUBLISHED, and the only ones FINDATA makes. An endpoint is added here when it
   * appears in their documentation (https://etax.kirs.gov.ng/api/partner/v1/docs), with its exact path; until then a
   * call to it is refused here and never leaves FINDATA. The sign-in (/oauth/token) is published and is not listed.
   * Paths are the part after TAX_APP_BASE_URL, without the query string.
   */
  static specifiedEndpoints: ReadonlyArray<{ method: 'GET' | 'POST'; path: string; scope: string }> = [
    // Taxpayer registry, delta sync. The documentation has no filter by NIN, TIN or RC number: it is paged, not looked up.
    { method: 'GET', path: '/taxpayers', scope: 'taxpayers.read' },
    // One taxpayer by TIN. {tin} stands for one path segment. 404 means "no such record".
    { method: 'GET', path: '/taxpayers/{tin}', scope: 'taxpayers.read' },
    // One company by CAC RC number. They accept it with or without "RC" and ignore leading zeros; it is sent as given.
    { method: 'GET', path: '/taxpayers/by-rc/{rcNumber}', scope: 'taxpayers.read' },
    // One individual by NIN.
    { method: 'GET', path: '/taxpayers/by-nin/{nin}', scope: 'taxpayers.read' },
  ];

  /** A published path matches exactly, except that {name} stands for one non-empty path segment. */
  private specifiedEntry(method: string, path: string) {
    const bare = path.split('?')[0];
    return TaxAppClient.specifiedEndpoints.find((e) => {
      if (e.method !== method) return false;
      if (!e.path.includes('{')) return e.path === bare;
      const want = e.path.split('/'); const have = bare.split('/');
      return want.length === have.length && want.every((seg, i) => (seg.startsWith('{') && seg.endsWith('}') ? have[i].length > 0 : seg === have[i]));
    });
  }

  private get baseUrl() { return (process.env.TAX_APP_BASE_URL || '').replace(/\/$/, ''); }
  private get apiKey() { return process.env.TAX_APP_API_KEY || ''; }
  private get clientId() { return process.env.TAX_APP_CLIENT_ID || ''; }
  private get clientSecret() { return process.env.TAX_APP_CLIENT_SECRET || ''; }
  private get usesOAuth() { return !!(this.clientId && this.clientSecret); }

  /** Bearer tokens by scope, kept until a minute before they expire. */
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();

  isConfigured(): boolean { return !!(this.baseUrl && (this.usesOAuth || this.apiKey)); }

  /** Throws a clear 503 when the link to the tax system is not set up. */
  assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException(
        'The State Tax System is not connected (TAX_APP_BASE_URL and either TAX_APP_CLIENT_ID + TAX_APP_CLIENT_SECRET or TAX_APP_API_KEY are not set). ' +
        'Registration needs the tax system; FINDATA does not issue its own numbers.',
      );
    }
  }

  /**
   * A bearer token for one scope, asked for with the client id and secret in the form body (the tax system also accepts
   * HTTP Basic). Any failure throws with the tax system's own reason where it gives one, so a failed sign-in is never
   * mistaken for "not registered". The token endpoint is limited to 30 calls a minute per address, hence the cache.
   */
  private async bearer(scope: string, fresh = false): Promise<string> {
    const hit = this.tokens.get(scope);
    if (!fresh && hit && hit.expiresAt - 60_000 > Date.now()) return hit.token;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TaxAppClient.TIMEOUT_MS);
    let res: { status: number; headers?: any; json: () => Promise<any> };
    try {
      const form = new URLSearchParams({ grant_type: 'client_credentials', scope, client_id: this.clientId, client_secret: this.clientSecret });
      res = await fetch(`${this.baseUrl}/oauth/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form.toString(),
        signal: ctrl.signal,
      });
    } catch (e: any) {
      this.logger.warn(`Tax system sign-in failed: ${e?.message}`);
      throw new ServiceUnavailableException('The State Tax System did not respond to sign-in. Nothing was registered; try again later.');
    } finally {
      clearTimeout(timer);
    }
    const data: any = await res.json().catch(() => ({}));
    const reason = data?.error_description ? ` (${data.error_description})` : '';
    this.logger.warn(res.status >= 300 ? `Tax system refused the sign-in: HTTP ${res.status} ${data?.error ?? ''}, scope ${scope}` : '');

    if (res.status === 403) {
      throw new ServiceUnavailableException(`The State Tax System refused the sign-in: this server's IP address is not on its allow-list${reason}. Nothing was registered.`);
    }
    if (res.status === 429) {
      const wait = Number(res.headers?.get?.('retry-after'));
      throw new ServiceUnavailableException(`The State Tax System is limiting sign-ins; try again ${wait > 0 ? `in ${wait} seconds` : 'in a minute'}. Nothing was registered.`);
    }
    if (res.status === 400 && data?.error === 'invalid_scope') {
      throw new ServiceUnavailableException(`The State Tax System has not given FINDATA the permission "${scope}"${reason}. Nothing was registered.`);
    }
    if (res.status < 200 || res.status >= 300 || !data?.access_token) {
      throw new ServiceUnavailableException(`The State Tax System refused the sign-in (HTTP ${res.status}${data?.error ? `: ${data.error}` : ''}${reason}). Nothing was registered.`);
    }
    // scopes the client does not hold are left out of the answer, so check the one asked for was granted
    if (typeof data.scope === 'string' && !data.scope.split(/\s+/).includes(scope)) {
      throw new ServiceUnavailableException(`The State Tax System did not grant the permission "${scope}" to FINDATA. Nothing was registered.`);
    }
    const seconds = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
    this.tokens.set(scope, { token: String(data.access_token), expiresAt: Date.now() + seconds * 1000 });
    return String(data.access_token);
  }

  private async call(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; data: any; retryAfter?: number }> {
    this.assertConfigured();
    const entry = this.specifiedEntry(method, path);
    if (!entry) {
      throw new ServiceUnavailableException(
        `${method} ${path.split('?')[0]} is not in the State Tax System's published specification yet, so FINDATA does not call it. Nothing was registered.`,
      );
    }
    const scope = entry.scope;
    // one retry, only if a token that looked valid is turned down (it may have been revoked or rotated)
    for (let attempt = 0; attempt < 2; attempt++) {
      const auth: Record<string, string> = this.usesOAuth
        ? { Authorization: `Bearer ${await this.bearer(scope, attempt > 0)}` }
        : { 'x-api-key': this.apiKey };
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TaxAppClient.TIMEOUT_MS);
      try {
        const res = await fetch(`${this.baseUrl}${path}`, {
          method,
          headers: {
            'Content-Type': 'application/json',
            ...auth,
            ...(method === 'POST' ? { 'Idempotency-Key': randomUUID() } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: ctrl.signal,
        });
        const data: any = await res.json().catch(() => ({}));
        if (res.status === 401 && this.usesOAuth && attempt === 0) { this.tokens.delete(scope); continue; }
        const retryAfter = Number((res as any).headers?.get?.('retry-after'));
        return { status: res.status, data, ...(retryAfter > 0 ? { retryAfter } : {}) };
      } catch (e: any) {
        this.logger.warn(`Tax system call ${method} ${path} failed: ${e?.message}`);
        throw new ServiceUnavailableException('The State Tax System did not respond. Nothing was registered; try again later.');
      } finally {
        clearTimeout(timer);
      }
    }
    throw new ServiceUnavailableException('The State Tax System refused the sign-in. Nothing was registered.');
  }

  /** The tax system's own explanation of a failed call: { error: { code, message, requestId } }. */
  private failure(what: string, r: { status: number; data: any; retryAfter?: number }): ServiceUnavailableException {
    const code = r.data?.error?.code ? String(r.data.error.code) : '';
    const id = r.data?.error?.requestId ? ` [request ${r.data.error.requestId}]` : '';
    if (r.status === 403 && code === 'IP_NOT_ALLOWED') return new ServiceUnavailableException(`${what}: this server's IP address is not on the State Tax System's allow-list.${id}`);
    if (r.status === 403 && code === 'INSUFFICIENT_SCOPE') return new ServiceUnavailableException(`${what}: the State Tax System has not given FINDATA that permission.${id}`);
    if (r.status === 429) return new ServiceUnavailableException(`${what}: the State Tax System is limiting requests; try again ${r.retryAfter ? `in ${r.retryAfter} seconds` : 'shortly'}.`);
    if (r.status === 400) return new ServiceUnavailableException(`${what}: the State Tax System rejected the request${r.data?.error?.message ? ` (${r.data.error.message})` : ''}.${id}`);
    return new ServiceUnavailableException(`${what} (HTTP ${r.status}${code ? `, ${code}` : ''}).${id}`);
  }

  /**
   * One page of the taxpayer registry (GET /taxpayers, delta sync). Only the documented filters are sent, and only
   * documented values; anything else is refused here. Deleted records come back whatever the filters.
   */
  async listTaxpayers(q: TaxAppTaxpayerQuery = {}): Promise<TaxAppTaxpayerPage> {
    const types = ['INDIVIDUAL', 'CORPORATE'];
    const statuses = ['ACTIVE', 'DORMANT', 'DEREGISTERED', 'SUSPENDED'];
    if (q.type !== undefined && !types.includes(q.type)) throw new ServiceUnavailableException(`type must be one of ${types.join(', ')}.`);
    if (q.status !== undefined && !statuses.includes(q.status)) throw new ServiceUnavailableException(`status must be one of ${statuses.join(', ')}.`);
    if (q.limit !== undefined && !(Number.isInteger(q.limit) && q.limit >= 1)) throw new ServiceUnavailableException('limit must be a whole number of 1 or more.');
    if (q.lga !== undefined && !Number.isInteger(q.lga)) throw new ServiceUnavailableException('lga must be a whole number (Kano LGA code).');
    for (const k of ['updatedSince', 'updatedUntil'] as const) {
      if (q[k] !== undefined && Number.isNaN(Date.parse(q[k] as string))) throw new ServiceUnavailableException(`${k} must be an ISO-8601 timestamp.`);
    }
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    const r = await this.call('GET', `/taxpayers${qs.toString() ? `?${qs.toString()}` : ''}`);
    if (r.status < 200 || r.status >= 300) throw this.failure('The State Tax System refused the taxpayer list', r);
    const page = r.data;
    if (!Array.isArray(page?.data) || typeof page?.meta?.hasMore !== 'boolean') {
      throw new ServiceUnavailableException('The State Tax System returned an unreadable taxpayer page.');
    }
    return {
      data: page.data as TaxAppTaxpayer[],
      meta: { count: Number(page.meta.count ?? page.data.length), nextCursor: page.meta.nextCursor ?? null, hasMore: page.meta.hasMore, asOf: page.meta.asOf },
    };
  }

  /**
   * One taxpayer by TIN (GET /taxpayers/{tin}). A 404 is the tax system's own answer, "no such record", and gives null;
   * anything else that is not a success throws, so a failed call is never read as "not registered".
   */
  async getTaxpayerByTin(tin: string): Promise<TaxAppTaxpayer | null> {
    const clean = String(tin ?? '').trim();
    if (!clean || clean.includes('/')) throw new ServiceUnavailableException('A TIN is needed to look a taxpayer up.');
    return this.getOneTaxpayer(`/taxpayers/${encodeURIComponent(clean)}`);
  }

  /**
   * One company by CAC RC number (GET /taxpayers/by-rc/{rcNumber}). The tax system accepts the number with or without
   * "RC" and ignores leading zeros, so it is passed on as given. A 404 ("no such record") gives null.
   */
  async getTaxpayerByRcNumber(rcNumber: string): Promise<TaxAppTaxpayer | null> {
    const clean = String(rcNumber ?? '').trim();
    if (!clean || clean.includes('/')) throw new ServiceUnavailableException('An RC number is needed to look a company up.');
    return this.getOneTaxpayer(`/taxpayers/by-rc/${encodeURIComponent(clean)}`);
  }

  /** One individual by NIN (GET /taxpayers/by-nin/{nin}). A 404 ("no such record") gives null. */
  async getTaxpayerByNin(nin: string): Promise<TaxAppTaxpayer | null> {
    const clean = String(nin ?? '').trim();
    if (!clean || clean.includes('/')) throw new ServiceUnavailableException('A NIN is needed to look an individual up.');
    return this.getOneTaxpayer(`/taxpayers/by-nin/${encodeURIComponent(clean)}`);
  }

  /** A single-taxpayer answer: { data: {...} }; 404 is "no such record"; anything else that is not a success throws. */
  private async getOneTaxpayer(path: string): Promise<TaxAppTaxpayer | null> {
    const r = await this.call('GET', path);
    if (r.status === 404) return null;
    if (r.status < 200 || r.status >= 300) throw this.failure('The State Tax System refused the taxpayer lookup', r);
    if (!r.data?.data || typeof r.data.data !== 'object' || !r.data.data.id) {
      throw new ServiceUnavailableException('The State Tax System returned an unreadable taxpayer.');
    }
    return r.data.data as TaxAppTaxpayer;
  }

  /**
   * Every page of the registry, following meta.nextCursor unchanged until hasMore is false. Stops with an error if the
   * cursor does not move (a loop) or the page limit is passed, rather than asking again for ever.
   */
  async *eachTaxpayerPage(q: Omit<TaxAppTaxpayerQuery, 'cursor'> = {}, maxPages = 100_000): AsyncGenerator<TaxAppTaxpayerPage> {
    let cursor: string | undefined;
    for (let n = 0; n < maxPages; n++) {
      const page = await this.listTaxpayers({ ...q, ...(cursor ? { cursor } : {}) });
      yield page;
      if (!page.meta.hasMore) return;
      if (!page.meta.nextCursor || page.meta.nextCursor === cursor) {
        throw new ServiceUnavailableException('The State Tax System says there are more taxpayers but gave no new cursor; stopped.');
      }
      cursor = page.meta.nextCursor;
    }
    throw new ServiceUnavailableException('Stopped: too many pages of taxpayers in one run.');
  }

  /**
   * Is this person/business already in the tax system? Asked of the published by-NIN and by-RC calls. A 404 is a real
   * "not found" (the caller may go on to register). A record that cannot safely be linked (deleted, merged into another,
   * or without a TIN), an error or a timeout all throw, so none of them is ever mistaken for "not registered".
   */
  async lookup(q: TaxAppLookupQuery): Promise<TaxAppLookupResult> {
    let tp: TaxAppTaxpayer | null;
    if (q.nin) tp = await this.getTaxpayerByNin(q.nin);
    else if (q.rcNumber) tp = await this.getTaxpayerByRcNumber(q.rcNumber);
    else throw new ServiceUnavailableException('Nothing to look up: the taxpayer has no NIN or RC number.');
    if (!tp) return { found: false };
    if (tp.deleted === true) throw new ServiceUnavailableException('The State Tax System has this record marked deleted; it was not linked. Nothing was registered.');
    if (tp.mergedIntoId) throw new ServiceUnavailableException(`The State Tax System has merged this record into another (${tp.mergedIntoId}); it was not linked. Nothing was registered.`);
    if (!tp.tin) throw new ServiceUnavailableException('The State Tax System returned a record without a TIN; it was not linked. Nothing was registered.');
    return { found: true, tin: String(tp.tin), taxpayerId: tp.id, status: tp.status };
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
