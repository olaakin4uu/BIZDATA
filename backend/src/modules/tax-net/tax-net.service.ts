import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/services/audit.service';
import { CryptoService } from '../../common/services/crypto.service';
import { ReportableService } from '../../common/services/reportable.service';
import { TaxAppClient, toRegistrationInput, missingPayeFields, missingTaxpayerFields } from '../tax-app/tax-app.client';
import { cleanExtra, withExtra } from './register-extra';

/**
 * Tax-net comparative & registration.
 *
 * Classifies every taxpayer we observe receiving money into one of three states,
 * each backed by a truth-of-record identifier:
 *   CAPTURED   — corporate with an RC number, or individual with a TIN (or matched NIN).
 *   UNVERIFIED — in the registry but the anchoring ID is missing/unconfirmed.
 *   INVISIBLE  — observed inflow but no registration at all.
 *
 * Registration links the taxpayer to the TIN held by the State Tax System (or has
 * that system register them) and moves them to CAPTURED — one at a time or in
 * bulk. FINDATA never issues a TIN of its own. Every action is audited.
 */
export type NetStatus = 'CAPTURED' | 'UNVERIFIED' | 'INVISIBLE';

@Injectable()
export class TaxNetService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private crypto: CryptoService,
    private reportable: ReportableService,
    private taxApp: TaxAppClient,
  ) {}

  /** Truth-of-record classification for one taxpayer row. */
  private classify(tp: {
    type: string; cacRcNumber: string | null; tinIndex: string | null; ninIndex: string | null;
  }): NetStatus {
    if (tp.type === 'CORPORATE') {
      return tp.cacRcNumber ? 'CAPTURED' : 'UNVERIFIED';
    }
    // Individual: TIN is the tax-net anchor; a matched NIN counts as verifiable.
    if (tp.tinIndex) return 'CAPTURED';
    if (tp.ninIndex) return 'UNVERIFIED'; // has identity but no TIN yet — registerable
    return 'INVISIBLE';
  }

  /**
   * The comparative report. Aggregates observed inflow per taxpayer from data
   * records, classifies each, and returns segment summaries plus a ranked list.
   */
  async report(opts: { status?: NetStatus; type?: string; page?: number; limit?: number; year?: number; payeGap?: boolean } = {}) {
    const page = Math.max(1, opts.page ?? 1);
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50));

    // STATUTORY REPORTING THRESHOLD — Tax Net only concerns parties that are
    // reportable (§29 cumulative monthly inflow >= their type threshold). Below-
    // threshold parties are never shown, however much data was uploaded.
    // Compute this FIRST and scope every subsequent record read to it — the old
    // version aggregated inflow + loaded a distinct taxpayer/provider list across
    // the WHOLE ~2M-row universe before filtering, OOM-crashing the backend.
    const reportableIds = await this.reportable.reportableTaxpayerIds({ year: opts.year });
    const reportableIdList = [...reportableIds];
    // Every read below passes the reportable set as a single `= ANY($1::text[])`
    // array bind — NOT a Prisma `in` list, which expands to one parameter per id
    // and trips Postgres' ~32k bind cap (P2029) once the reportable population is
    // large. Aggregations stay in SQL so the ~2M-row table never lands in heap.
    const recYear = opts.year ? `AND "periodYear" = ${Number(opts.year)}` : '';

    // Observed inflow + record count per reportable taxpayer (₦0 account-opening
    // rows excluded so the per-taxpayer "records" count reflects real transactions).
    const inflowRows = reportableIdList.length === 0 ? [] : await this.prisma.$queryRawUnsafe<
      { taxpayerId: string; inflow: string | null; records: bigint }[]
    >(
      `SELECT "taxpayerId", COALESCE(SUM("totalInflow"),0) AS inflow, COUNT(*)::bigint AS records
         FROM data_records
        WHERE "taxpayerId" = ANY($1::text[]) ${recYear}
          AND (payload->>'recordKind') IS DISTINCT FROM 'ACCOUNT_OPENED'
        GROUP BY "taxpayerId"`,
      reportableIdList,
    );
    const inflowByTp = new Map<string, { inflow: number; records: number }>();
    for (const r of inflowRows) {
      inflowByTp.set(r.taxpayerId, { inflow: Number(r.inflow ?? 0), records: Number(r.records) });
    }

    // Which provider(s) each taxpayer's data was pulled from — reportable only.
    const provLinks = reportableIdList.length === 0 ? [] : await this.prisma.$queryRawUnsafe<
      { taxpayerId: string; name: string | null }[]
    >(
      `SELECT DISTINCT dr."taxpayerId", p."name"
         FROM data_records dr
         JOIN data_providers p ON p.id = dr."providerId"
        WHERE dr."taxpayerId" = ANY($1::text[]) ${opts.year ? `AND dr."periodYear" = ${Number(opts.year)}` : ''}`,
      reportableIdList,
    );
    const providersByTp = new Map<string, Set<string>>();
    for (const l of provLinks) {
      if (!l.taxpayerId) continue;
      const set = providersByTp.get(l.taxpayerId) ?? new Set<string>();
      if (l.name) set.add(l.name);
      providersByTp.set(l.taxpayerId, set);
    }

    // Reportable taxpayers only (identity fields — no PII decryption to classify).
    const taxpayers = reportableIdList.length === 0 ? [] : await this.prisma.$queryRawUnsafe<
      {
        id: string; type: string; status: string; firstName: string | null; lastName: string | null;
        businessName: string | null; cacRcNumber: string | null; tinIndex: string | null;
        ninIndex: string | null; bvnIndex: string | null; stateOfResidence: string | null;
        sector: string | null; payeStatus: string | null; payeRegNumber: string | null;
      }[]
    >(
      `SELECT id, type, status, "firstName", "lastName", "businessName", "cacRcNumber",
              "tinIndex", "ninIndex", "bvnIndex", "stateOfResidence", sector,
              "payeStatus", "payeRegNumber"
         FROM taxpayers WHERE id = ANY($1::text[])`,
      reportableIdList,
    );

    // Segment summary across ALL taxpayers.
    const summary: Record<NetStatus, { count: number; observedInflow: number }> = {
      CAPTURED: { count: 0, observedInflow: 0 },
      UNVERIFIED: { count: 0, observedInflow: 0 },
      INVISIBLE: { count: 0, observedInflow: 0 },
    };
    const enriched = taxpayers.map((tp) => {
      const net = this.classify(tp);
      const obs = inflowByTp.get(tp.id) ?? { inflow: 0, records: 0 };
      summary[net].count += 1;
      summary[net].observedInflow += obs.inflow;
      const provs = [...(providersByTp.get(tp.id) ?? [])];
      // PAYE gap: a CORPORATE observed earning money that the Tax app has NOT
      // confirmed as PAYE-registered. A strong lead that an employer is off PAYE.
      const payeStatus = tp.payeStatus ?? 'UNKNOWN';
      const payeGap = tp.type === 'CORPORATE' && obs.inflow > 0 && payeStatus !== 'REGISTERED';
      return {
        id: tp.id, type: tp.type, status: tp.status,
        name: tp.type === 'CORPORATE' ? (tp.businessName ?? '—') : [tp.firstName, tp.lastName].filter(Boolean).join(' ') || '—',
        rcNumber: tp.cacRcNumber,
        hasTin: !!tp.tinIndex, hasNin: !!tp.ninIndex, hasBvn: !!tp.bvnIndex,
        stateOfResidence: tp.stateOfResidence, sector: tp.sector,
        netStatus: net, observedInflow: obs.inflow, recordCount: obs.records,
        payeStatus, payeRegNumber: tp.payeRegNumber, payeGap,
        providers: provs,                              // all source providers
        sourceProvider: provs[0] ?? null,              // primary (first) source
        providerCount: provs.length,
      };
    });

    // Filter + rank by observed inflow (biggest first — the enforcement priority).
    let list = enriched;
    if (opts.status) list = list.filter((x) => x.netStatus === opts.status);
    if (opts.type) list = list.filter((x) => x.type === opts.type);
    if (opts.payeGap) list = list.filter((x) => x.payeGap);
    list.sort((a, b) => b.observedInflow - a.observedInflow);

    // PAYE-gap tally across ALL taxpayers (independent of the current filter).
    const payeGapAll = enriched.filter((x) => x.payeGap);
    const payeGapSummary = {
      count: payeGapAll.length,
      observedInflow: payeGapAll.reduce((s, x) => s + x.observedInflow, 0),
    };

    const total = list.length;
    const pageRows = list.slice((page - 1) * limit, (page - 1) * limit + limit);
    // what the State Tax System said about each (from the latest confirmation run); none if it has never been run
    const kirs = await this.kirsFindings(pageRows.map((r) => r.id));
    const rows = pageRows.map((r) => ({ ...r, kirs: kirs.get(r.id) ?? null }));

    return {
      summary: {
        captured: summary.CAPTURED,
        unverified: summary.UNVERIFIED,
        invisible: summary.INVISIBLE,
        totalTaxpayers: taxpayers.length,
        // coverage = share of taxpayers legitimately in the net
        coveragePct: taxpayers.length ? Math.round((summary.CAPTURED.count / taxpayers.length) * 100) : 0,
        payeGap: payeGapSummary,
      },
      rows, total, page, limit,
    };
  }

  /**
   * Bring ONE taxpayer into the net — through the State Tax System, never by
   * making a number up.
   *
   *   1. Staff typed a TIN they took from the tax system → link it.
   *   2. Otherwise ask the tax system (by NIN / RC number):
   *        found      → link the real TIN already issued          (LINKED)
   *        not found  → ask the tax system to register them       (REGISTERED)
   *                     through its own registration process;
   *                     if it holds the request for an officer    (PENDING_APPROVAL)
   *        lookup/registration fails or the link is not set up → error, nothing
   *        is written (a failed lookup is never treated as "not registered").
   */
  private async kirsFindings(ids: string[]): Promise<Map<string, { result: string; status: string | null; checkedAt: Date }>> {
    const out = new Map<string, { result: string; status: string | null; checkedAt: Date }>();
    if (!ids.length) return out;
    try {
      const rows = await this.prisma.$queryRawUnsafe<{ taxpayerId: string; result: string; kirsStatus: string | null; checkedAt: Date }[]>(
        `SELECT "taxpayerId", "result", "kirsStatus", "checkedAt" FROM "taxpayer_kirs_checks" WHERE "taxpayerId" = ANY($1::text[])`, ids,
      );
      for (const r of rows) out.set(r.taxpayerId, { result: r.result, status: r.kirsStatus, checkedAt: r.checkedAt });
    } catch {
      // the table does not exist until the first confirmation run: the report simply has no findings yet
    }
    return out;
  }

  /**
   * A read-only check of the link to the State Tax System: /health (needs no sign-in), then /sync/manifest (signs in and
   * reads the record counts). It registers nothing and links nothing, and each step reports in plain words what went
   * wrong (credentials refused, this server's IP not on their allow-list, a permission not given, ...).
   */
  async taxSystemStatus(staffId?: string) {
    const configured = this.taxApp.isConfigured();
    const out: {
      configured: boolean; address: string; checkedAt: string;
      health: { ok: boolean; status?: string; environment?: string; version?: string; time?: string; message?: string } | null;
      manifest: { ok: boolean; asOf?: string; taxpayers?: unknown; returns?: unknown; payments?: unknown; message?: string } | null;
    } = { configured, address: process.env.TAX_APP_BASE_URL || '', checkedAt: new Date().toISOString(), health: null, manifest: null };
    try {
      const h = await this.taxApp.health();
      out.health = { ok: true, status: h.status, environment: h.environment, version: h.version, time: h.time };
    } catch (e: any) {
      out.health = { ok: false, message: e?.message ?? 'The health check failed.' };
    }
    if (configured) {
      try {
        const m = await this.taxApp.getSyncManifest();
        out.manifest = { ok: true, asOf: m.asOf, taxpayers: m.taxpayers ?? null, returns: m.returns ?? null, payments: m.payments ?? null };
      } catch (e: any) {
        out.manifest = { ok: false, message: e?.message ?? 'The record count request failed.' };
      }
    }
    await this.audit.log({
      actorType: 'STAFF', actorId: staffId, staffId,
      action: 'CHECK_TAX_SYSTEM', entity: 'TaxSystem', entityId: 'STATUS',
      afterJson: { configured, healthOk: out.health?.ok ?? false, manifestOk: out.manifest?.ok ?? null, environment: out.health?.environment ?? null },
    });
    return out;
  }

  /**
   * What the Register form needs to know: what kind of request this would be, what FINDATA already holds, and which of the
   * details the State Tax System REQUIRES are still missing. Reads only; nothing is sent.
   */
  async registerPreview(taxpayerId: string) {
    const tp = await this.prisma.taxpayer.findUnique({ where: { id: taxpayerId } });
    if (!tp) throw new NotFoundException('Taxpayer not found');
    const nin = tp.ninEnc ? this.crypto.decrypt(tp.ninEnc) : null;
    const paye = tp.type === 'CORPORATE' && tp.isLimitedLiability;
    const missing = paye
      ? missingPayeFields({ businessName: tp.businessName, rcNumber: tp.cacRcNumber, tin: null, address: tp.address, sourceCaseId: tp.id })
      : missingTaxpayerFields(toRegistrationInput(tp, nin));
    return {
      id: tp.id,
      name: tp.type === 'CORPORATE' ? (tp.businessName ?? '—') : [tp.firstName, tp.lastName].filter(Boolean).join(' ') || '—',
      kind: (paye ? 'PAYE' : tp.type === 'CORPORATE' ? 'PIT_BUSINESS_NAME' : 'PIT_INDIVIDUAL') as 'PAYE' | 'PIT_BUSINESS_NAME' | 'PIT_INDIVIDUAL',
      alreadyHasTin: !!tp.tinIndex, hasNin: !!nin, hasRc: !!tp.cacRcNumber, configured: this.taxApp.isConfigured(),
      known: {
        phone: tp.phone, email: tp.email, address: tp.address, stateOfResidence: tp.stateOfResidence, businessType: tp.businessType,
        dateOfBirth: tp.dateOfBirth ? tp.dateOfBirth.toISOString().slice(0, 10) : null,
      },
      missing,
    };
  }

  async register(taxpayerId: string, staffId: string, opts: { tin?: string; extra?: unknown } = {}) {
    const extra = cleanExtra(opts.extra);
    const tp = await this.prisma.taxpayer.findUnique({ where: { id: taxpayerId } });
    if (!tp) throw new NotFoundException('Taxpayer not found');
    if (tp.tinIndex) throw new BadRequestException('Taxpayer already has a TIN — already in the net.');

    let tin = opts.tin && opts.tin.trim() ? opts.tin.trim() : '';
    let outcome: 'LINKED' | 'REGISTERED' | 'PENDING_APPROVAL' | 'MANUAL_LINK' = 'MANUAL_LINK';

    if (!tin) {
      this.taxApp.assertConfigured();
      const nin = tp.ninEnc ? this.crypto.decrypt(tp.ninEnc) : null;
      const rc = tp.cacRcNumber ?? null;
      if (!nin && !rc) {
        throw new BadRequestException('This taxpayer has no NIN or RC number, so the tax system cannot be checked. Resolve the identity first.');
      }

      const found = await this.taxApp.lookup({ nin, rcNumber: nin ? null : rc });
      if (found.found && found.tin) {
        tin = found.tin; outcome = 'LINKED';
      } else {
        // Not in the tax system → register through its own process.
        if (tp.type === 'CORPORATE' && tp.isLimitedLiability) {
          throw new BadRequestException(
            'This is a limited liability company and is not in the tax system. The State does not register limited companies for income tax — use "Register PAYE" instead.',
          );
        }
        const reg = await this.taxApp.registerTaxpayer(withExtra(toRegistrationInput(tp, nin), extra));
        if (reg.status === 'PENDING_APPROVAL' || !reg.tin) {
          await this.audit.log({
            actorType: 'STAFF', actorId: staffId, staffId,
            action: 'REGISTER_TAXPAYER_TAXNET', entity: 'Taxpayer', entityId: taxpayerId,
            afterJson: { outcome: 'PENDING_APPROVAL', taxSystemId: reg.taxpayerId ?? null, registrationId: reg.registrationId ?? null },
          });
          return { id: tp.id, tin: null as string | null, netStatus: 'UNVERIFIED' as NetStatus, outcome: 'PENDING_APPROVAL' as const };
        }
        tin = reg.tin;
        outcome = reg.alreadyRegistered ? 'LINKED' : 'REGISTERED';
      }
    }

    // Uniqueness guard on the blind index.
    const tinIndex = this.crypto.blindIndex(tin);
    const clash = await this.prisma.taxpayer.findFirst({ where: { tinIndex, NOT: { id: taxpayerId } } });
    if (clash) throw new BadRequestException('That TIN is already assigned to another taxpayer in FINDATA — review for a duplicate record.');

    const updated = await this.prisma.taxpayer.update({
      where: { id: taxpayerId },
      data: { tinEnc: this.crypto.encrypt(tin), tinIndex, status: 'ACTIVE' },
    });

    await this.audit.log({
      actorType: 'STAFF', actorId: staffId, staffId,
      action: 'REGISTER_TAXPAYER_TAXNET',
      entity: 'Taxpayer', entityId: taxpayerId,
      afterJson: { outcome, source: outcome === 'MANUAL_LINK' ? 'STAFF_ENTERED' : 'TAX_SYSTEM' },
    });

    return { id: updated.id, tin, netStatus: 'CAPTURED' as NetStatus, outcome };
  }

  /**
   * Auto/bulk register. Assigns a provisional TIN to every currently-registerable
   * taxpayer (INVISIBLE or UNVERIFIED individuals with no TIN). Optionally scoped
   * to a list of ids, a minimum observed inflow, or a cap on how many to process.
   */
  // Hard ceiling on a single auto-register run. This mutates taxpayers (assigns
  // TINs) irreversibly, so a caller that omits ids/limit must NOT be able to
  // sweep the whole ~1.5M-individual universe in one unbounded, un-audited-per-
  // batch mutation. Callers register in explicit, capped batches instead.
  private static readonly AUTO_REGISTER_MAX = 5000;
  private static readonly AUTO_REGISTER_DEFAULT = 1000;

  async autoRegister(staffId: string, opts: { ids?: string[]; minInflow?: number; limit?: number } = {}) {
    // Resolve a bounded cap up front and push it into the query so we never even
    // LOAD more than the cap (the old code loaded every TIN-less individual).
    const cap = Math.min(
      TaxNetService.AUTO_REGISTER_MAX,
      Math.max(1, opts.limit && opts.limit > 0 ? opts.limit : TaxNetService.AUTO_REGISTER_DEFAULT),
    );

    // Fail fast, before touching anything, if the tax system link is not set up.
    this.taxApp.assertConfigured();

    // Candidates: individuals without a TIN that have a NIN to check against the
    // tax system (corporates are captured via RC).
    let candidates = await this.prisma.taxpayer.findMany({
      where: {
        type: 'INDIVIDUAL',
        tinIndex: null,
        ninIndex: { not: null },
        ...(opts.ids?.length ? { id: { in: opts.ids } } : {}),
      },
      select: { id: true },
      // When a min-inflow gate is set we over-fetch (cap*4) then filter down to
      // cap below; otherwise take exactly the cap.
      take: opts.minInflow && opts.minInflow > 0 ? cap * 4 : cap,
    });

    // Optional min-inflow gate — only register those actually receiving money above a floor.
    if (opts.minInflow && opts.minInflow > 0) {
      const inflow = await this.prisma.dataRecord.groupBy({
        by: ['taxpayerId'],
        where: { taxpayerId: { in: candidates.map((c) => c.id) } },
        _sum: { totalInflow: true },
      });
      const ok = new Set(inflow.filter((r) => Number(r._sum.totalInflow ?? 0) >= opts.minInflow!).map((r) => r.taxpayerId!));
      candidates = candidates.filter((c) => ok.has(c.id));
    }

    // Final hard cap regardless of path.
    candidates = candidates.slice(0, cap);

    let registered = 0, linked = 0, pending = 0, failed = 0;
    let firstError: string | null = null;
    const assigned: { id: string; tin: string }[] = [];
    for (const c of candidates) {
      try {
        const r = await this.register(c.id, staffId, {}); // audits each individually
        if (r.outcome === 'PENDING_APPROVAL') pending += 1;
        else if (r.outcome === 'LINKED') { linked += 1; assigned.push({ id: r.id, tin: r.tin! }); }
        else { registered += 1; assigned.push({ id: r.id, tin: r.tin! }); }
      } catch (e: any) {
        failed += 1;
        firstError = firstError ?? (e?.message ?? 'failed');
        // The tax system itself is down: stop instead of failing every row.
        if (e?.getStatus?.() === 503) break;
      }
    }

    await this.audit.log({
      actorType: 'STAFF', actorId: staffId, staffId,
      action: 'AUTO_REGISTER_TAXNET',
      entity: 'Taxpayer', entityId: 'BATCH',
      afterJson: { registered, linked, pending, failed, minInflow: opts.minInflow ?? null, scopedIds: opts.ids?.length ?? null },
    });

    return { registered, linked, pending, failed, firstError, candidates: candidates.length, assigned };
  }
}
