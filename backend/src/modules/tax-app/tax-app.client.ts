import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'crypto';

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

/**
 * A filed return / assessment as the State Tax System documents it (GET /returns). Money is decimal TEXT, never a number.
 * A deleted record may carry only id, tin, deleted, updatedAt and taxType.
 */
export interface TaxAppReturn {
  id: string;
  taxpayerId?: string | null; tin?: string | null; rcNumber?: string | null;
  year?: number | null; period?: string | null;
  taxType?: string | null; taxCode?: string | null;
  grossIncome?: string | null; assessableIncome?: string | null; reliefsAndDeductions?: string | null;
  chargeableIncome?: string | null; taxAssessed?: string | null;
  currency?: string | null;
  assessmentType?: string | null; assessmentSource?: string | null;
  status?: string | null; paymentStatus?: string | null;
  filedAt?: string | null; dueAt?: string | null; isLate?: boolean | null;
  supersededById?: string | null;
  deleted: boolean;
  updatedAt: string;
}
export interface TaxAppReturnPage {
  data: TaxAppReturn[];
  meta: { count: number; nextCursor: string | null; hasMore: boolean; asOf?: string };
}
/** The filters the documentation lists for GET /returns, and no others. */
export interface TaxAppReturnQuery {
  /** Strictly greater than; ISO-8601. */
  updatedSince?: string;
  /** Inclusive upper bound. */
  updatedUntil?: string;
  /** The tax system's default is 100; its maximum is not published, so none is assumed. */
  limit?: number;
  /** meta.nextCursor from the previous page, unchanged. */
  cursor?: string;
  year?: number;
  taxType?: 'PIT' | 'PAYE' | 'WHT' | 'CGT' | 'STAMP_DUTY' | 'LEVY' | 'OTHER';
  tin?: string;
  taxpayerId?: string;
  rcNumber?: string;
}

/**
 * A tax payment as the State Tax System documents it (GET /payments). `amountPaid` is decimal TEXT, never a number.
 * A deleted record may carry only id, tin, deleted, updatedAt and taxType.
 */
export interface TaxAppPayment {
  id: string;
  taxpayerId?: string | null; tin?: string | null; rcNumber?: string | null;
  taxType?: string | null; taxCode?: string | null;
  year?: number | null; period?: string | null;
  amountPaid?: string | null; currency?: string | null;
  reference?: string | null; transactionReference?: string | null;
  status?: 'PENDING' | 'CONFIRMED' | 'REVERSED' | 'REFUNDED' | string | null;
  paidAt?: string | null; confirmedAt?: string | null;
  assessmentId?: string | null; revenueHead?: string | null; paymentChannel?: string | null;
  deleted: boolean;
  updatedAt: string;
}
export interface TaxAppPaymentPage {
  data: TaxAppPayment[];
  meta: { count: number; nextCursor: string | null; hasMore: boolean; asOf?: string };
}
/** The filters the documentation lists for GET /payments, and no others. */
export interface TaxAppPaymentQuery {
  /** Strictly greater than; ISO-8601. */
  updatedSince?: string;
  /** Inclusive upper bound. */
  updatedUntil?: string;
  /** The tax system's default is 100; its maximum is not published, so none is assumed. */
  limit?: number;
  /** meta.nextCursor from the previous page, unchanged. */
  cursor?: string;
  taxType?: 'PIT' | 'PAYE' | 'WHT' | 'CGT' | 'STAMP_DUTY' | 'LEVY' | 'OTHER';
  year?: number;
  /** eeziTax itself records only PENDING and CONFIRMED. */
  status?: 'PENDING' | 'CONFIRMED' | 'REVERSED' | 'REFUNDED';
  tin?: string;
  taxpayerId?: string;
  rcNumber?: string;
}

export interface TaxAppLookupQuery { nin?: string | null; rcNumber?: string | null; tin?: string | null }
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
  gender?: 'M' | 'F' | null;
  city?: string | null;
  /** Kano LGA code, a whole number. The tax system REQUIRES it for every registration. */
  lgaCode?: number | null;
  occupation?: string | null;
  /** BUSINESS_NAME only; the tax system requires both: SOLE_PROPRIETOR or PARTNERSHIP, and the proprietors. */
  legalForm?: 'SOLE_PROPRIETOR' | 'PARTNERSHIP' | null;
  proprietors?: { firstName: string; middleName?: string | null; lastName: string; nin?: string | null }[] | null;
  /** Taxpayer address. The tax system REQUIRES it. */
  sourceCaseId: string;
}
export interface TaxAppRegisterTaxpayerResult {
  /**
   * PENDING_APPROVAL: a KIRS officer must approve first, so there is no TIN yet (always the answer for a new request).
   * REGISTERED: the person was already registered, and `tin` is the existing one.
   */
  status: 'REGISTERED' | 'PENDING_APPROVAL';
  tin?: string;
  taxpayerId?: string;
  /** The tax system's id for the request, to ask about its decision later. */
  registrationId?: string;
  /** true when the tax system found the person was already registered and returned the existing TIN. */
  alreadyRegistered?: boolean;
}

export interface TaxAppRegisterPayeInput {
  businessName: string | null; rcNumber: string | null; tin: string | null; sourceCaseId: string;
  /** The tax system REQUIRES the address, the Kano LGA code and the estimated number of employees. */
  address?: string | null; lgaCode?: number | null; estimatedEmployees?: number | null;
  phone?: string | null; email?: string | null; city?: string | null; state?: string | null;
  sector?: string | null; natureOfBusiness?: string | null;
}
export interface TaxAppRegisterPayeResult {
  /** PENDING_APPROVAL: waiting for an officer. REGISTERED: already registered; `payeRegNumber` is the company's TIN (eeziTax has no separate PAYE number). */
  status: 'REGISTERED' | 'PENDING_APPROVAL';
  payeRegNumber?: string;
  employerId?: string;
  registrationId?: string;
}

/** Shape FINDATA keeps for a taxpayer, as far as registration needs it. */
export interface RegistrableTaxpayer {
  id: string; type: string;
  firstName: string | null; middleName: string | null; lastName: string | null;
  dateOfBirth: Date | null; businessName: string | null; cacRcNumber: string | null;
  phone: string | null; email: string | null; address: string | null;
  stateOfResidence: string | null; sector: string | null; businessType: string | null;
  /** Not held by FINDATA yet; passed on as soon as a taxpayer record carries them. The tax system requires the LGA code. */
  lgaCode?: number | null; gender?: 'M' | 'F' | null; city?: string | null; occupation?: string | null;
  legalForm?: 'SOLE_PROPRIETOR' | 'PARTNERSHIP' | null;
  proprietors?: { firstName: string; middleName?: string | null; lastName: string; nin?: string | null }[] | null;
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
    lgaCode: tp.lgaCode ?? null, gender: tp.gender ?? null, city: tp.city ?? null, occupation: tp.occupation ?? null,
    legalForm: tp.legalForm ?? null, proprietors: tp.proprietors ?? null,
    sourceCaseId: tp.id,
  };
}

export interface TaxAppBulkLookupItem { ref: string; nin?: string | null; rcNumber?: string | null }
export interface TaxAppBulkLookupResult { ref: string; found: boolean; tin?: string; taxpayerId?: string }
export interface TaxAppBulkRegisterResult {
  ref: string;
  /** ALREADY_REGISTERED carries the existing TIN; PENDING_APPROVAL waits for an officer (no TIN yet); ERROR failed. */
  status: 'ALREADY_REGISTERED' | 'PENDING_APPROVAL' | 'ERROR';
  tin?: string; taxpayerId?: string; registrationId?: string; error?: string;
}
export interface TaxAppBulkPayeResult {
  ref: string;
  status: 'REGISTERED' | 'PENDING_APPROVAL' | 'ERROR';
  /** true only when the company is already registered and `payeRegNumber` (its TIN) is known. */
  ok: boolean;
  payeRegNumber?: string; employerId?: string; registrationId?: string; error?: string;
}

/** A registration request as the State Tax System documents it. */
export interface TaxAppRegistration {
  registrationId: string;
  type?: string | null;
  status: 'PENDING_APPROVAL' | 'REGISTERED' | 'REJECTED' | 'DUPLICATE' | string;
  sourceSystem?: string | null; sourceReference?: string | null;
  name?: string | null; taxpayerId?: string | null; tin?: string | null; taxpayerStatus?: string | null;
  registrationDate?: string | null; taxOffice?: string | null;
  /** For a company PAYE registration this is the company's TIN. */
  payeNumber?: string | null; employerId?: string | null;
  reason?: string | null;
  submittedAt?: string | null; decidedAt?: string | null; updatedAt?: string | null;
}
export interface TaxAppRegistrationPage {
  data: TaxAppRegistration[];
  meta: { count: number; nextCursor: string | null; hasMore: boolean; asOf?: string };
}
/** The filters the documentation lists for GET /registrations, and no others. */
export interface TaxAppRegistrationQuery {
  updatedSince?: string;
  limit?: number;
  cursor?: string;
  status?: 'PENDING_APPROVAL' | 'REGISTERED' | 'REJECTED' | 'DUPLICATE';
}

export interface TaxAppDatasetCount { records: number; deleted: number; active: number; latestUpdatedAt: string | null }
/** GET /sync/manifest: pull with updatedUntil=<asOf> and compare the count with `records`. Only datasets the token can read appear. */
export interface TaxAppSyncManifest {
  asOf: string;
  taxpayers?: TaxAppDatasetCount; returns?: TaxAppDatasetCount; payments?: TaxAppDatasetCount;
}
export interface TaxAppHealth { status: string; environment: string; version: string; time: string }

const blank = (v: unknown): boolean =>
  v === undefined || v === null || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

/**
 * The fields the State Tax System REQUIRES for an individual or business-name registration (its schemas
 * IndividualRegistration and BusinessNameRegistration), by name as they are sent. Empty when the request is complete.
 */
export function missingTaxpayerFields(i: TaxAppRegisterTaxpayerInput): string[] {
  const need: Record<string, unknown> = i.registrationType === 'INDIVIDUAL'
    ? { firstName: i.firstName, lastName: i.lastName, dateOfBirth: i.dateOfBirth, nin: i.nin, phone: i.phone, address: i.address, lgaCode: i.lgaCode }
    : { businessName: i.businessName, legalForm: i.legalForm, natureOfBusiness: i.businessType, proprietors: i.proprietors, phone: i.phone, address: i.address, lgaCode: i.lgaCode };
  const missing = Object.entries(need).filter(([, v]) => blank(v)).map(([k]) => k);
  if (!blank(i.lgaCode) && !Number.isInteger(i.lgaCode)) missing.push('lgaCode (a whole number)');
  return missing;
}

/** The same for a company PAYE registration (CompanyPayeRegistration). */
export function missingPayeFields(i: TaxAppRegisterPayeInput): string[] {
  const need: Record<string, unknown> = { businessName: i.businessName, rcNumber: i.rcNumber, address: i.address, lgaCode: i.lgaCode, estimatedEmployees: i.estimatedEmployees };
  const missing = Object.entries(need).filter(([, v]) => blank(v)).map(([k]) => k);
  if (!blank(i.lgaCode) && !Number.isInteger(i.lgaCode)) missing.push('lgaCode (a whole number)');
  if (!blank(i.estimatedEmployees) && !Number.isInteger(i.estimatedEmployees)) missing.push('estimatedEmployees (a whole number)');
  return missing;
}

const incomplete = (what: string, missing: string[]): string =>
  `Cannot ask the State Tax System to register this ${what}: it requires ${missing.join(', ')}, which FINDATA does not hold for it yet. Nothing was sent.`;

/** Drops empty values: a field FINDATA does not hold is left out of a request rather than sent blank. */
function prune(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== ''));
}

/**
 * The same key for the same case, every time (a version-5-style UUID from the case reference), so a retry after a
 * timeout is the tax system's replay and not a second registration.
 */
export function idempotencyKeyFor(kind: 'pit' | 'paye', ref: string): string {
  const h = createHash('sha1').update(`FINDATA:${kind}:${ref}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50; h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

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
  static specifiedEndpoints: ReadonlyArray<{ method: 'GET' | 'POST'; path: string; scope: string | null }> = [
    // Taxpayer registry, delta sync. The documentation has no filter by NIN, TIN or RC number: it is paged, not looked up.
    { method: 'GET', path: '/taxpayers', scope: 'taxpayers.read' },
    // One taxpayer by TIN. {tin} stands for one path segment. 404 means "no such record".
    { method: 'GET', path: '/taxpayers/{tin}', scope: 'taxpayers.read' },
    // One company by CAC RC number. They accept it with or without "RC" and ignore leading zeros; it is sent as given.
    { method: 'GET', path: '/taxpayers/by-rc/{rcNumber}', scope: 'taxpayers.read' },
    // One individual by NIN.
    { method: 'GET', path: '/taxpayers/by-nin/{nin}', scope: 'taxpayers.read' },
    // Filed returns and assessments, delta sync. One record per eeziTax assessment; MDA non-tax revenue is not included.
    { method: 'GET', path: '/returns', scope: 'returns.read' },
    // Tax payments, delta sync.
    { method: 'GET', path: '/payments', scope: 'payments.read' },
    // Is this person or business already registered? Give exactly one of nin, rcNumber or tin. An unknown identifier is
    // 200 { matched: false }, never an error.
    { method: 'GET', path: '/identity/resolve', scope: 'taxpayers.read' },
    // Up to 500 at once: { items: [{ ref, nin | rcNumber }] } -> { data: [one result per item, in order], meta: { count } }.
    // A bad item gets an error entry and the batch continues; more than 500 is 413.
    { method: 'POST', path: '/identity/resolve/bulk', scope: 'taxpayers.read' },
    // Registration. Every request waits for a KIRS officer's approval: no TIN exists until they decide. A single call takes
    // an Idempotency-Key header (UUID); the bulk calls take an idempotencyKey in each item.
    { method: 'POST', path: '/taxpayers/registrations', scope: 'registrations.write' },
    { method: 'POST', path: '/taxpayers/registrations/bulk', scope: 'registrations.write' },
    { method: 'POST', path: '/paye/registrations', scope: 'registrations.write' },
    { method: 'POST', path: '/paye/registrations/bulk', scope: 'registrations.write' },
    // Our own registration requests and their decisions. The documentation does not say which scope these need;
    // registrations.write is assumed (they are the requests that scope creates).
    { method: 'GET', path: '/registrations', scope: 'registrations.write' },
    { method: 'GET', path: '/registrations/{registrationId}', scope: 'registrations.write' },
    // Record counts per dataset, to prove a sync complete. Only datasets the token can read are reported, so all three
    // read scopes are asked for and whichever are held are used.
    { method: 'GET', path: '/sync/manifest', scope: 'taxpayers.read returns.read payments.read' },
    // Service health. No token needed.
    { method: 'GET', path: '/health', scope: null },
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
    // scopes the client does not hold are left out of the answer, so check at least one asked for was granted
    if (typeof data.scope === 'string') {
      const granted = data.scope.split(/\s+/);
      if (!scope.split(' ').some((s) => granted.includes(s))) {
        throw new ServiceUnavailableException(`The State Tax System did not grant the permission "${scope}" to FINDATA. Nothing was registered.`);
      }
    }
    const seconds = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
    this.tokens.set(scope, { token: String(data.access_token), expiresAt: Date.now() + seconds * 1000 });
    return String(data.access_token);
  }

  private async call(
    method: 'GET' | 'POST', path: string, body?: unknown, headers: Record<string, string> = {},
  ): Promise<{ status: number; data: any; retryAfter?: number }> {
    const entry = this.specifiedEntry(method, path);
    if (!entry) {
      throw new ServiceUnavailableException(
        `${method} ${path.split('?')[0]} is not in the State Tax System's published specification yet, so FINDATA does not call it. Nothing was registered.`,
      );
    }
    const scope = entry.scope;
    if (scope === null) {
      if (!this.baseUrl) throw new ServiceUnavailableException('The State Tax System address (TAX_APP_BASE_URL) is not set.');
    } else {
      this.assertConfigured();
    }
    // one retry, only if a token that looked valid is turned down (it may have been revoked or rotated)
    for (let attempt = 0; attempt < 2; attempt++) {
      const auth: Record<string, string> = scope === null
        ? {}
        : this.usesOAuth
          ? { Authorization: `Bearer ${await this.bearer(scope, attempt > 0)}` }
          : { 'x-api-key': this.apiKey };
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), TaxAppClient.TIMEOUT_MS);
      try {
        const res = await fetch(`${this.baseUrl}${path}`, {
          method,
          headers: { 'Content-Type': 'application/json', ...auth, ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: ctrl.signal,
        });
        const data: any = await res.json().catch(() => ({}));
        if (res.status === 401 && scope !== null && this.usesOAuth && attempt === 0) { this.tokens.delete(scope); continue; }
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
    if (r.status === 413) return new ServiceUnavailableException(`${what}: the batch is larger than the State Tax System accepts (500).`);
    const fields = r.data?.error?.details && typeof r.data.error.details === 'object' && Object.keys(r.data.error.details).length
      ? ` Fields: ${Object.keys(r.data.error.details).join(', ')}.` : '';
    if (r.status === 422) return new ServiceUnavailableException(`${what}: the State Tax System did not accept the request${r.data?.error?.message ? ` (${r.data.error.message})` : ''}.${fields}${id}`);
    if (r.status === 400) return new ServiceUnavailableException(`${what}: the State Tax System rejected the request${r.data?.error?.message ? ` (${r.data.error.message})` : ''}.${fields}${id}`);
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
    return this.getPage<TaxAppTaxpayer>('/taxpayers', q as Record<string, unknown>, 'taxpayer list');
  }

  /** A delta-sync page: { data: [...], meta: { count, nextCursor, hasMore, asOf } }. Only the filters given are sent. */
  private async getPage<T>(path: string, q: Record<string, unknown>, what: string): Promise<{ data: T[]; meta: { count: number; nextCursor: string | null; hasMore: boolean; asOf?: string } }> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    const r = await this.call('GET', `${path}${qs.toString() ? `?${qs.toString()}` : ''}`);
    if (r.status < 200 || r.status >= 300) throw this.failure(`The State Tax System refused the ${what}`, r);
    const page = r.data;
    if (!Array.isArray(page?.data) || typeof page?.meta?.hasMore !== 'boolean') {
      throw new ServiceUnavailableException(`The State Tax System returned an unreadable ${what} page.`);
    }
    return {
      data: page.data as T[],
      meta: { count: Number(page.meta.count ?? page.data.length), nextCursor: page.meta.nextCursor ?? null, hasMore: page.meta.hasMore, asOf: page.meta.asOf },
    };
  }

  /**
   * One page of filed returns and assessments (GET /returns, delta sync). Only the documented filters and values are
   * sent; anything else is refused here. Money fields come back as decimal text and are passed on untouched.
   */
  async listReturns(q: TaxAppReturnQuery = {}): Promise<TaxAppReturnPage> {
    const taxTypes = ['PIT', 'PAYE', 'WHT', 'CGT', 'STAMP_DUTY', 'LEVY', 'OTHER'];
    if (q.taxType !== undefined && !taxTypes.includes(q.taxType)) throw new ServiceUnavailableException(`taxType must be one of ${taxTypes.join(', ')}.`);
    if (q.limit !== undefined && !(Number.isInteger(q.limit) && q.limit >= 1)) throw new ServiceUnavailableException('limit must be a whole number of 1 or more.');
    if (q.year !== undefined && !Number.isInteger(q.year)) throw new ServiceUnavailableException('year must be a whole number, for example 2025.');
    for (const k of ['updatedSince', 'updatedUntil'] as const) {
      if (q[k] !== undefined && Number.isNaN(Date.parse(q[k] as string))) throw new ServiceUnavailableException(`${k} must be an ISO-8601 timestamp.`);
    }
    return this.getPage<TaxAppReturn>('/returns', q as Record<string, unknown>, 'returns list');
  }

  /**
   * One page of tax payments (GET /payments, delta sync). Only the documented filters and values are sent; anything
   * else is refused here. `amountPaid` comes back as decimal text and is passed on untouched.
   */
  async listPayments(q: TaxAppPaymentQuery = {}): Promise<TaxAppPaymentPage> {
    const taxTypes = ['PIT', 'PAYE', 'WHT', 'CGT', 'STAMP_DUTY', 'LEVY', 'OTHER'];
    const statuses = ['PENDING', 'CONFIRMED', 'REVERSED', 'REFUNDED'];
    if (q.taxType !== undefined && !taxTypes.includes(q.taxType)) throw new ServiceUnavailableException(`taxType must be one of ${taxTypes.join(', ')}.`);
    if (q.status !== undefined && !statuses.includes(q.status)) throw new ServiceUnavailableException(`status must be one of ${statuses.join(', ')}.`);
    if (q.limit !== undefined && !(Number.isInteger(q.limit) && q.limit >= 1)) throw new ServiceUnavailableException('limit must be a whole number of 1 or more.');
    if (q.year !== undefined && !Number.isInteger(q.year)) throw new ServiceUnavailableException('year must be a whole number, for example 2025.');
    for (const k of ['updatedSince', 'updatedUntil'] as const) {
      if (q[k] !== undefined && Number.isNaN(Date.parse(q[k] as string))) throw new ServiceUnavailableException(`${k} must be an ISO-8601 timestamp.`);
    }
    return this.getPage<TaxAppPayment>('/payments', q as Record<string, unknown>, 'payments list');
  }

  /** Every page of payments, following meta.nextCursor unchanged until hasMore is false (stops if the cursor does not move). */
  async *eachPaymentPage(q: Omit<TaxAppPaymentQuery, 'cursor'> = {}, maxPages = 100_000): AsyncGenerator<TaxAppPaymentPage> {
    let cursor: string | undefined;
    for (let n = 0; n < maxPages; n++) {
      const page = await this.listPayments({ ...q, ...(cursor ? { cursor } : {}) });
      yield page;
      if (!page.meta.hasMore) return;
      if (!page.meta.nextCursor || page.meta.nextCursor === cursor) {
        throw new ServiceUnavailableException('The State Tax System says there are more payments but gave no new cursor; stopped.');
      }
      cursor = page.meta.nextCursor;
    }
    throw new ServiceUnavailableException('Stopped: too many pages of payments in one run.');
  }

  /** Every page of returns, following meta.nextCursor unchanged until hasMore is false (stops if the cursor does not move). */
  async *eachReturnPage(q: Omit<TaxAppReturnQuery, 'cursor'> = {}, maxPages = 100_000): AsyncGenerator<TaxAppReturnPage> {
    let cursor: string | undefined;
    for (let n = 0; n < maxPages; n++) {
      const page = await this.listReturns({ ...q, ...(cursor ? { cursor } : {}) });
      yield page;
      if (!page.meta.hasMore) return;
      if (!page.meta.nextCursor || page.meta.nextCursor === cursor) {
        throw new ServiceUnavailableException('The State Tax System says there are more returns but gave no new cursor; stopped.');
      }
      cursor = page.meta.nextCursor;
    }
    throw new ServiceUnavailableException('Stopped: too many pages of returns in one run.');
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
   * Is this person/business already in the tax system? Asked of /identity/resolve with exactly one of NIN, RC number or
   * TIN (the NIN wins when more are given). The tax system answers an unknown identifier with a clean { matched: false }:
   * that is a real "not found". Anything else (an error, a timeout, an answer that cannot be read) throws, so a failed
   * lookup is never mistaken for "not registered".
   */
  async lookup(q: TaxAppLookupQuery): Promise<TaxAppLookupResult> {
    const qs = new URLSearchParams();
    if (q.nin) qs.set('nin', q.nin); else if (q.rcNumber) qs.set('rcNumber', q.rcNumber); else if (q.tin) qs.set('tin', q.tin);
    if (![...qs.keys()].length) throw new ServiceUnavailableException('Nothing to look up: the taxpayer has no NIN, RC number or TIN.');
    const r = await this.call('GET', `/identity/resolve?${qs.toString()}`);
    if (r.status >= 200 && r.status < 300) {
      if (r.data?.matched === false) return { found: false };
      if (r.data?.matched === true && r.data?.tin) {
        return { found: true, tin: String(r.data.tin), taxpayerId: r.data.taxpayerId, status: r.data.status };
      }
      throw new ServiceUnavailableException('The State Tax System returned an unreadable lookup answer.');
    }
    throw this.failure('The State Tax System lookup failed', r);
  }

  /** The documented body for one individual or business-name registration. A field FINDATA does not hold is left out. */
  private taxpayerBody(input: TaxAppRegisterTaxpayerInput): Record<string, unknown> {
    const individual = input.registrationType === 'INDIVIDUAL';
    return prune({
      type: input.registrationType,
      sourceSystem: 'FINDATA',
      sourceReference: input.sourceCaseId,
      ...(individual
        ? { firstName: input.firstName, middleName: input.middleName, lastName: input.lastName, dateOfBirth: input.dateOfBirth, gender: input.gender, nin: input.nin, occupation: input.occupation }
        : {
            businessName: input.businessName, legalForm: input.legalForm, cacNumber: input.rcNumber, natureOfBusiness: input.businessType,
            proprietors: (input.proprietors ?? []).map((p) => prune({ firstName: p.firstName, middleName: p.middleName, lastName: p.lastName, nin: p.nin })),
          }),
      phone: input.phone, email: input.email, address: input.address, city: input.city, lgaCode: input.lgaCode,
      state: input.stateOfResidence, sector: input.sector,
    });
  }

  /** The documented body for one company PAYE registration. */
  private payeBody(input: TaxAppRegisterPayeInput): Record<string, unknown> {
    return prune({
      sourceSystem: 'FINDATA', sourceReference: input.sourceCaseId,
      businessName: input.businessName, rcNumber: input.rcNumber, tin: input.tin,
      address: input.address, lgaCode: input.lgaCode, estimatedEmployees: input.estimatedEmployees,
      phone: input.phone, email: input.email, city: input.city, state: input.state, sector: input.sector, natureOfBusiness: input.natureOfBusiness,
    });
  }

  /** The answer to a single registration: 202 PENDING_APPROVAL, or 200 ALREADY_REGISTERED / ALREADY_REQUESTED. */
  private readRegistrationAnswer(r: { status: number; data: any; retryAfter?: number }, what: string): { done: boolean; reg: any } {
    if (r.status !== 200 && r.status !== 202) throw this.failure(`The State Tax System refused the ${what}`, r);
    const result = String(r.data?.result ?? '');
    const reg = r.data?.registration;
    if (!reg?.registrationId) throw new ServiceUnavailableException(`The State Tax System returned an unreadable ${what} answer.`);
    if (result === 'PENDING_APPROVAL' || result === 'ALREADY_REQUESTED') return { done: false, reg };
    if (result === 'ALREADY_REGISTERED') return { done: true, reg };
    throw new ServiceUnavailableException(`The State Tax System returned an unreadable ${what} answer.`);
  }

  /**
   * Ask the State Tax System to register an individual or business name (personal income tax). It is always a request
   * for a KIRS officer's approval: the answer has no TIN, only a registration id to ask about later. If the person is
   * already registered the existing TIN comes back and is returned as such.
   */
  async registerTaxpayer(input: TaxAppRegisterTaxpayerInput): Promise<TaxAppRegisterTaxpayerResult> {
    const missing = missingTaxpayerFields(input);
    if (missing.length) throw new BadRequestException(incomplete(input.registrationType === 'INDIVIDUAL' ? 'person' : 'business name', missing));
    const r = await this.call('POST', '/taxpayers/registrations', this.taxpayerBody(input), { 'Idempotency-Key': idempotencyKeyFor('pit', input.sourceCaseId) });
    const a = this.readRegistrationAnswer(r, 'registration');
    if (a.done) {
      if (!a.reg.tin) throw new ServiceUnavailableException('The State Tax System says this person is already registered but gave no TIN; nothing was linked.');
      return { status: 'REGISTERED', alreadyRegistered: true, tin: String(a.reg.tin), taxpayerId: a.reg.taxpayerId, registrationId: a.reg.registrationId };
    }
    return { status: 'PENDING_APPROVAL', registrationId: a.reg.registrationId, taxpayerId: a.reg.taxpayerId };
  }

  /**
   * Ask the State Tax System to register a limited company for staff PAYE. eeziTax has no separate PAYE number: an
   * employer files under its TIN, so the "PAYE number" of an already-registered company is its TIN. A new request waits
   * for an officer's approval, which also creates the company's taxpayer record if it has none.
   */
  async registerPaye(input: TaxAppRegisterPayeInput): Promise<TaxAppRegisterPayeResult> {
    const missing = missingPayeFields(input);
    if (missing.length) throw new BadRequestException(incomplete('company for PAYE', missing));
    const r = await this.call('POST', '/paye/registrations', this.payeBody(input), { 'Idempotency-Key': idempotencyKeyFor('paye', input.sourceCaseId) });
    const a = this.readRegistrationAnswer(r, 'PAYE registration');
    if (a.done) {
      const number = a.reg.payeNumber ?? a.reg.tin;
      if (!number) throw new ServiceUnavailableException('The State Tax System says this company is already registered but gave no number; nothing was recorded.');
      return { status: 'REGISTERED', payeRegNumber: String(number), employerId: a.reg.employerId ?? undefined, registrationId: a.reg.registrationId };
    }
    return { status: 'PENDING_APPROVAL', registrationId: a.reg.registrationId };
  }

  // ── Bulk calls (up to BULK_MAX items per request) ──────────────────────────
  static readonly BULK_MAX = 500;

  private async bulk(path: string, items: unknown[], key: 'data' | 'results' = 'results'): Promise<any[]> {
    if (items.length > TaxAppClient.BULK_MAX) throw new ServiceUnavailableException(`A batch is at most ${TaxAppClient.BULK_MAX} items; this one has ${items.length}.`);
    const r = await this.call('POST', path, { items });
    if (r.status < 200 || r.status >= 300) throw this.failure('The State Tax System refused the batch', r);
    if (!Array.isArray(r.data?.[key])) throw new ServiceUnavailableException('The State Tax System returned an unreadable batch answer.');
    return r.data[key];
  }

  /** Which of these are already in the tax system? Anything not answered is simply absent from the map (never "not found"). */
  async lookupBulk(items: TaxAppBulkLookupItem[]): Promise<Map<string, TaxAppBulkLookupResult>> {
    const out = new Map<string, TaxAppBulkLookupResult>();
    // exactly the documented item: a ref and one identifier (the NIN wins when both are held)
    const body = items.map((i) => (i.nin ? { ref: i.ref, nin: i.nin } : { ref: i.ref, rcNumber: i.rcNumber }));
    const results = await this.bulk('/identity/resolve/bulk', body, 'data');
    for (const r of results) {
      if (r?.error) continue;                 // a bad item: unanswered, never "not found"
      if (!r?.ref) continue;
      if (r.matched === true && r.tin) out.set(String(r.ref), { ref: String(r.ref), found: true, tin: String(r.tin), taxpayerId: r.taxpayerId });
      else if (r.matched === false) out.set(String(r.ref), { ref: String(r.ref), found: false });
    }
    return out;
  }

  /** Read one item of a bulk registration answer: { sourceReference, httpStatus, result, registration, error }. */
  private bulkItem(r: any): { ref: string; error?: string; done?: boolean; reg?: any } | null {
    const ref = String(r?.sourceReference ?? '');
    if (!ref) return null;
    const http = Number(r.httpStatus);
    if (r.error || (http && http >= 400)) return { ref, error: String(r?.error?.message ?? r?.error?.code ?? `HTTP ${http}`) };
    const result = String(r.result ?? '');
    const reg = r.registration;
    if (!reg?.registrationId) return { ref, error: 'unreadable answer' };
    if (result === 'ALREADY_REGISTERED') return { ref, done: true, reg };
    if (result === 'PENDING_APPROVAL' || result === 'ALREADY_REQUESTED') return { ref, done: false, reg };
    return { ref, error: 'unreadable answer' };
  }

  /** Request registration for a batch (personal income tax). Answers are matched back by `sourceReference` (our case id). */
  async registerTaxpayersBulk(items: TaxAppRegisterTaxpayerInput[]): Promise<Map<string, TaxAppBulkRegisterResult>> {
    const out = new Map<string, TaxAppBulkRegisterResult>();
    const ready: TaxAppRegisterTaxpayerInput[] = [];
    for (const i of items) {
      const missing = missingTaxpayerFields(i);
      if (missing.length) out.set(i.sourceCaseId, { ref: i.sourceCaseId, status: 'ERROR', error: `not sent, the tax system requires: ${missing.join(', ')}` });
      else ready.push(i);
    }
    if (!ready.length) return out;
    const body = ready.map((i) => ({ ...this.taxpayerBody(i), idempotencyKey: idempotencyKeyFor('pit', i.sourceCaseId) }));
    for (const r of await this.bulk('/taxpayers/registrations/bulk', body, 'data')) {
      const x = this.bulkItem(r);
      if (!x) continue;
      if (x.error) out.set(x.ref, { ref: x.ref, status: 'ERROR', error: x.error });
      else if (x.done && x.reg.tin) out.set(x.ref, { ref: x.ref, status: 'ALREADY_REGISTERED', tin: String(x.reg.tin), taxpayerId: x.reg.taxpayerId, registrationId: x.reg.registrationId });
      else if (x.done) out.set(x.ref, { ref: x.ref, status: 'ERROR', error: 'already registered, but no TIN was given' });
      else out.set(x.ref, { ref: x.ref, status: 'PENDING_APPROVAL', taxpayerId: x.reg.taxpayerId, registrationId: x.reg.registrationId });
    }
    return out;
  }

  /** Request PAYE registration for a batch of limited companies. */
  async registerPayeBulk(items: TaxAppRegisterPayeInput[]): Promise<Map<string, TaxAppBulkPayeResult>> {
    const out = new Map<string, TaxAppBulkPayeResult>();
    const ready: TaxAppRegisterPayeInput[] = [];
    for (const i of items) {
      const missing = missingPayeFields(i);
      if (missing.length) out.set(i.sourceCaseId, { ref: i.sourceCaseId, status: 'ERROR', ok: false, error: `not sent, the tax system requires: ${missing.join(', ')}` });
      else ready.push(i);
    }
    if (!ready.length) return out;
    const body = ready.map((i) => ({ ...this.payeBody(i), idempotencyKey: idempotencyKeyFor('paye', i.sourceCaseId) }));
    for (const r of await this.bulk('/paye/registrations/bulk', body, 'data')) {
      const x = this.bulkItem(r);
      if (!x) continue;
      if (x.error) { out.set(x.ref, { ref: x.ref, status: 'ERROR', ok: false, error: x.error }); continue; }
      if (x.done) {
        const number = x.reg.payeNumber ?? x.reg.tin;
        if (number) out.set(x.ref, { ref: x.ref, status: 'REGISTERED', ok: true, payeRegNumber: String(number), employerId: x.reg.employerId ?? undefined, registrationId: x.reg.registrationId });
        else out.set(x.ref, { ref: x.ref, status: 'ERROR', ok: false, error: 'already registered, but no number was given' });
      } else out.set(x.ref, { ref: x.ref, status: 'PENDING_APPROVAL', ok: false, registrationId: x.reg.registrationId });
    }
    return out;
  }

  /** The decision on one registration request (GET /registrations/{registrationId}). 404 ("no such record") gives null. */
  async getRegistration(registrationId: string): Promise<TaxAppRegistration | null> {
    const id = String(registrationId ?? '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new ServiceUnavailableException('A registration id is a UUID.');
    const r = await this.call('GET', `/registrations/${id}`);
    if (r.status === 404) return null;
    if (r.status < 200 || r.status >= 300) throw this.failure('The State Tax System refused the registration status request', r);
    if (!r.data?.data?.registrationId) throw new ServiceUnavailableException('The State Tax System returned an unreadable registration.');
    return r.data.data as TaxAppRegistration;
  }

  /** One page of our registration requests, by updatedAt (poll for decisions). Only the documented filters are sent. */
  async listRegistrations(q: TaxAppRegistrationQuery = {}): Promise<TaxAppRegistrationPage> {
    const statuses = ['PENDING_APPROVAL', 'REGISTERED', 'REJECTED', 'DUPLICATE'];
    if (q.status !== undefined && !statuses.includes(q.status)) throw new ServiceUnavailableException(`status must be one of ${statuses.join(', ')}.`);
    if (q.limit !== undefined && !(Number.isInteger(q.limit) && q.limit >= 1)) throw new ServiceUnavailableException('limit must be a whole number of 1 or more.');
    if (q.updatedSince !== undefined && Number.isNaN(Date.parse(q.updatedSince))) throw new ServiceUnavailableException('updatedSince must be an ISO-8601 timestamp.');
    return this.getPage<TaxAppRegistration>('/registrations', q as Record<string, unknown>, 'registrations list');
  }

  /** Every page of registration requests, following meta.nextCursor unchanged until hasMore is false. */
  async *eachRegistrationPage(q: Omit<TaxAppRegistrationQuery, 'cursor'> = {}, maxPages = 100_000): AsyncGenerator<TaxAppRegistrationPage> {
    let cursor: string | undefined;
    for (let n = 0; n < maxPages; n++) {
      const page = await this.listRegistrations({ ...q, ...(cursor ? { cursor } : {}) });
      yield page;
      if (!page.meta.hasMore) return;
      if (!page.meta.nextCursor || page.meta.nextCursor === cursor) {
        throw new ServiceUnavailableException('The State Tax System says there are more registrations but gave no new cursor; stopped.');
      }
      cursor = page.meta.nextCursor;
    }
    throw new ServiceUnavailableException('Stopped: too many pages of registrations in one run.');
  }

  /** Record counts per dataset (GET /sync/manifest): pull with updatedUntil=<asOf> and compare the count with `records`. */
  async getSyncManifest(): Promise<TaxAppSyncManifest> {
    const r = await this.call('GET', '/sync/manifest');
    if (r.status < 200 || r.status >= 300) throw this.failure('The State Tax System refused the sync manifest request', r);
    if (typeof r.data?.asOf !== 'string') throw new ServiceUnavailableException('The State Tax System returned an unreadable sync manifest.');
    return r.data as TaxAppSyncManifest;
  }

  /** Service health (GET /health). Needs no token, and not even a client id. 503 means its database is unreachable. */
  async health(): Promise<TaxAppHealth> {
    const r = await this.call('GET', '/health');
    if (r.status === 503) throw new ServiceUnavailableException('The State Tax System says its database is unreachable.');
    if (r.status < 200 || r.status >= 300) throw this.failure('The State Tax System health check failed', r);
    if (typeof r.data?.status !== 'string') throw new ServiceUnavailableException('The State Tax System returned an unreadable health answer.');
    return r.data as TaxAppHealth;
  }
}
