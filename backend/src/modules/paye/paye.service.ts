import { Injectable, BadRequestException, NotFoundException, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/services/audit.service';
import { CryptoService } from '../../common/services/crypto.service';
import { TaxAppClient } from '../tax-app/tax-app.client';
import { cleanExtra, withPayeExtra } from '../tax-net/register-extra';

/**
 * PAYE / employer-registration tracking.
 *
 * BIZDATA cannot know PAYE-registration status natively — it lives in the KIRS
 * Tax app. Two ways it arrives:
 *   1. The Tax app pushes it in bulk via POST /integration/paye (matched by
 *      RC number or TIN, exactly like the declared-income integration).
 *   2. A staff member sets it manually on one taxpayer.
 *
 * A CORPORATE taxpayer that is observed earning (has data_records) but whose
 * payeStatus is not 'REGISTERED' is a PAYE-gap lead — surfaced in Tax Net.
 */
@Injectable()
export class PayeService {
  private readonly logger = new Logger(PayeService.name);

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private crypto: CryptoService,
    private taxApp: TaxAppClient,
  ) {}

  // ─── Bulk push from the Tax app (API-key authenticated) ─────────────────────
  async processJson(
    body: any,
    opts: { dryRun?: boolean; partnerName?: string } = {},
  ) {
    const rows: any[] = Array.isArray(body) ? body : Array.isArray(body?.records) ? body.records : null;
    if (!rows) throw new BadRequestException('Body must be a JSON array (or { records: [...] }).');

    const str = (v: any) => (v == null ? undefined : String(v).trim() || undefined);
    const bool = (v: any) => v === true || v === 'true' || v === 1 || v === '1' || v === 'REGISTERED';

    let matched = 0, updated = 0, unmatched = 0;
    const errors: string[] = [];

    for (let i = 0; i < rows.length; i++) {
      const it = rows[i];
      const where = `row ${i + 1}`;
      const rc = str(it?.rcNumber ?? it?.cacRcNumber ?? it?.taxpayerCacRcNumber);
      const tin = str(it?.tin ?? it?.taxpayerTin);
      const payeRegNumber = str(it?.payeRegNumber ?? it?.payeNumber ?? it?.employerRegNumber);
      // Explicit registered flag; default to REGISTERED when a PAYE number is present.
      const registered = it?.registered != null ? bool(it.registered) : !!payeRegNumber;

      if (!rc && !tin) { errors.push(`${where}: needs rcNumber or tin.`); unmatched++; continue; }

      const tp = await this.prisma.taxpayer.findFirst({
        where: {
          OR: [
            ...(rc ? [{ cacRcNumber: rc }] : []),
            ...(tin ? [{ tinIndex: this.crypto.blindIndex(tin)! }] : []),
          ],
        },
        select: { id: true },
      });
      if (!tp) { errors.push(`${where}: no taxpayer matches ${rc ? `RC ${rc}` : `TIN`}.`); unmatched++; continue; }

      matched++;
      if (opts.dryRun) continue;

      await this.prisma.taxpayer.update({
        where: { id: tp.id },
        data: {
          payeStatus: registered ? 'REGISTERED' : 'NOT_REGISTERED',
          payeRegNumber: payeRegNumber ?? undefined,
          payeVerifiedAt: new Date(),
          payeSource: 'TAX_APP_SYNC',
        },
      });
      updated++;
    }

    if (!opts.dryRun) {
      await this.audit.log({
        actorType: 'SYSTEM',
        action: 'SYNC_PAYE',
        entity: 'Taxpayer',
        afterJson: { matched, updated, unmatched, ...(opts.partnerName ? { partner: opts.partnerName } : {}) },
      });
    }

    return { total: rows.length, matched, updated, unmatched, dryRun: !!opts.dryRun, errors: errors.slice(0, 50) };
  }

  // ─── Manual staff override for a single taxpayer ────────────────────────────
  async setManual(
    taxpayerId: string,
    dto: { status: string; payeRegNumber?: string },
    staffId?: string,
  ) {
    const status = String(dto?.status || '').toUpperCase();
    if (!['REGISTERED', 'NOT_REGISTERED', 'UNKNOWN'].includes(status)) {
      throw new BadRequestException('status must be REGISTERED, NOT_REGISTERED or UNKNOWN');
    }
    const tp = await this.prisma.taxpayer.findUnique({ where: { id: taxpayerId }, select: { id: true } });
    if (!tp) throw new NotFoundException('Taxpayer not found');

    const updated = await this.prisma.taxpayer.update({
      where: { id: taxpayerId },
      data: {
        payeStatus: status,
        payeRegNumber: dto.payeRegNumber ?? undefined,
        payeVerifiedAt: new Date(),
        payeSource: 'MANUAL',
      },
      select: { id: true, payeStatus: true, payeRegNumber: true, payeVerifiedAt: true, payeSource: true },
    });

    await this.audit.log({
      actorType: 'STAFF',
      actorId: staffId,
      staffId,
      action: 'SET_PAYE_STATUS',
      entity: 'Taxpayer',
      entityId: taxpayerId,
      afterJson: { status, payeRegNumber: dto.payeRegNumber ?? null },
    });

    return updated;
  }

  // ─── Register an employer for PAYE (one) ────────────────────────────────────
  // Registers through the State Tax System's own PAYE registration. FINDATA never
  // issues a PAYE number itself: if the tax system is not connected or refuses,
  // this fails and nothing changes. Only meaningful for corporates.
  async registerForPaye(taxpayerId: string, staffId?: string, extraRaw?: unknown) {
    const extra = cleanExtra(extraRaw);
    const tp = await this.prisma.taxpayer.findUnique({
      where: { id: taxpayerId },
      select: { id: true, type: true, businessName: true, cacRcNumber: true, tinEnc: true, payeStatus: true, address: true, phone: true, email: true, stateOfResidence: true, sector: true, businessType: true },
    });
    if (!tp) throw new NotFoundException('Taxpayer not found');
    if (tp.type !== 'CORPORATE') throw new BadRequestException('PAYE registration applies to corporate employers only.');
    if (tp.payeStatus === 'REGISTERED') throw new BadRequestException('Already PAYE-registered.');

    const tin = tp.tinEnc ? this.crypto.decrypt(tp.tinEnc) : null;
    const result = await this.taxApp.registerPaye(withPayeExtra({
      businessName: tp.businessName, rcNumber: tp.cacRcNumber, tin, sourceCaseId: tp.id,
      address: tp.address, phone: tp.phone, email: tp.email, state: tp.stateOfResidence, sector: tp.sector, natureOfBusiness: tp.businessType,
    }, extra));

    // A new request waits for a KIRS officer's approval: there is no number yet, so nothing is recorded as registered.
    if (result.status === 'PENDING_APPROVAL' || !result.payeRegNumber) {
      await this.audit.log({
        actorType: 'STAFF', actorId: staffId, staffId,
        action: 'REGISTER_PAYE_REQUESTED',
        entity: 'Taxpayer', entityId: tp.id,
        afterJson: { outcome: 'PENDING_APPROVAL', registrationId: result.registrationId ?? null, source: 'TAX_SYSTEM' },
      });
      return {
        id: tp.id, payeStatus: tp.payeStatus, payeRegNumber: null as string | null, payeSource: null as string | null,
        pending: true as const, official: true, provider: 'TAX_APP' as const,
      };
    }

    const updated = await this.prisma.taxpayer.update({
      where: { id: tp.id },
      data: {
        payeStatus: 'REGISTERED',
        payeRegNumber: result.payeRegNumber,
        payeVerifiedAt: new Date(),
        payeSource: 'TAX_APP_SYNC',
      },
      select: { id: true, payeStatus: true, payeRegNumber: true, payeSource: true },
    });

    await this.audit.log({
      actorType: 'STAFF', actorId: staffId, staffId,
      action: 'REGISTER_PAYE',
      entity: 'Taxpayer', entityId: tp.id,
      afterJson: { payeRegNumber: result.payeRegNumber, employerId: result.employerId ?? null, source: 'TAX_SYSTEM' },
    });

    return { ...updated, pending: false as const, official: true, provider: 'TAX_APP' as const };
  }

  // ─── Bulk / auto register the PAYE-gap corporates ───────────────────────────
  // Candidates: CORPORATE, observed earning, not yet REGISTERED. Optionally
  // scoped to ids, gated by a minimum observed inflow, or capped.
  async autoRegisterPaye(
    staffId?: string,
    opts: { ids?: string[]; minInflow?: number; limit?: number } = {},
  ) {
    // Fail fast if the tax system link is not set up, before touching anything.
    this.taxApp.assertConfigured();
    let candidates = await this.prisma.taxpayer.findMany({
      where: {
        type: 'CORPORATE',
        NOT: { payeStatus: 'REGISTERED' },
        ...(opts.ids?.length ? { id: { in: opts.ids } } : {}),
      },
      select: { id: true },
    });

    // Only those actually observed receiving money (the definition of the gap),
    // optionally above a minimum inflow floor.
    const inflow = await this.prisma.dataRecord.groupBy({
      by: ['taxpayerId'],
      where: { taxpayerId: { in: candidates.map((c) => c.id) } },
      _sum: { totalInflow: true },
    });
    const floor = opts.minInflow && opts.minInflow > 0 ? opts.minInflow : 0;
    const earning = new Set(
      inflow.filter((r) => Number(r._sum.totalInflow ?? 0) > floor).map((r) => r.taxpayerId!),
    );
    candidates = candidates.filter((c) => earning.has(c.id));
    if (opts.limit && opts.limit > 0) candidates = candidates.slice(0, opts.limit);

    let registered = 0, pending = 0, failed = 0;
    let firstError: string | null = null;
    const assigned: { id: string; payeRegNumber: string }[] = [];
    for (const c of candidates) {
      try {
        const r = await this.registerForPaye(c.id, staffId); // audits each individually
        if (r.pending) { pending += 1; continue; }     // waiting for a KIRS officer: no number yet
        assigned.push({ id: r.id, payeRegNumber: r.payeRegNumber! });
        registered += 1;
      } catch (e: any) {
        failed += 1;
        firstError = firstError ?? (e?.message ?? 'failed');
        // The tax system itself is down: stop instead of failing every row.
        if (e?.getStatus?.() === 503) break;
      }
    }

    await this.audit.log({
      actorType: 'STAFF', actorId: staffId, staffId,
      action: 'AUTO_REGISTER_PAYE',
      entity: 'Taxpayer',
      afterJson: { registered, pending, failed, candidates: candidates.length, minInflow: opts.minInflow ?? null, provider: 'TAX_APP' },
    });

    return { registered, pending, failed, firstError, candidates: candidates.length, provider: 'TAX_APP', assigned };
  }
}
