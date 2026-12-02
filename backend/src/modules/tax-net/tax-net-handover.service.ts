import { BadRequestException, ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Workbook } from 'exceljs';
import { Readable } from 'stream';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/services/audit.service';
import { CryptoService } from '../../common/services/crypto.service';
import { ReportableService } from '../../common/services/reportable.service';
import { PiiAccessService } from '../../common/services/pii-access.service';
import { buildExcelWatermarkPng } from '../../common/services/excel-watermark';
import { TaxAppClient, toRegistrationInput, type TaxAppRegisterTaxpayerInput } from '../tax-app/tax-app.client';

/**
 * Handing the "not in the tax net yet" list to the State Tax System.
 *
 * FINDATA never issues a TIN or PAYE number. Three ways to get real ones:
 *   1. export()  — a watermarked Excel the tax system's staff work from;
 *   2. importReturned() — they send back the numbers they issued, we store them;
 *   3. push()    — FINDATA sends the list straight to the tax system's bulk
 *                  registration API (lookup first, register only the not-found).
 *
 * The list = reportable (§29) taxpayers with no TIN:
 *   PIT  : individuals with a NIN, and non-limited businesses with an RC/BN number;
 *   PAYE : limited liability companies observed earning and not PAYE-registered.
 * Observed income amounts are never included.
 */
export type HandoverKind = 'pit' | 'paye' | 'all';

const ID_SHEET_HEAD = 'FINDATA ref';
const TIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]{3,29}$/;

@Injectable()
export class TaxNetHandoverService {
  private readonly logger = new Logger(TaxNetHandoverService.name);
  static readonly EXPORT_MAX = 20000;
  static readonly PUSH_MAX = 2000;
  static readonly PUSH_DEFAULT = 500;
  private pushing = false;

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private crypto: CryptoService,
    private reportable: ReportableService,
    private pii: PiiAccessService,
    private taxApp: TaxAppClient,
  ) {}

  // ─── who is on the list ────────────────────────────────────────────────────
  private async scopeIds(): Promise<string[]> {
    return [...(await this.reportable.reportableTaxpayerIds({}))];
  }

  private pitWhere = `t."tinIndex" IS NULL AND (
      (t.type = 'INDIVIDUAL' AND t."ninIndex" IS NOT NULL)
      OR (t.type = 'CORPORATE' AND t."isLimitedLiability" = false AND t."cacRcNumber" IS NOT NULL))`;
  private payeWhere = `t.type = 'CORPORATE' AND t."isLimitedLiability" = true
      AND COALESCE(t."payeStatus",'UNKNOWN') <> 'REGISTERED' AND COALESCE(i.s,0) > 0`;

  private async idsFor(where: string, ids: string[], limit?: number): Promise<string[]> {
    if (!ids.length) return [];
    const rows = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `SELECT t.id FROM taxpayers t
         LEFT JOIN (SELECT "taxpayerId", SUM("totalInflow") AS s FROM data_records
                     WHERE "taxpayerId" = ANY($1::text[]) GROUP BY 1) i ON i."taxpayerId" = t.id
        WHERE t.id = ANY($1::text[]) AND ${where}
        ORDER BY COALESCE(i.s,0) DESC, t.id ${limit ? `LIMIT ${Math.floor(limit)}` : ''}`,
      ids,
    );
    return rows.map((r) => r.id);
  }

  /** How many are waiting (no amounts, no names). */
  async summary() {
    const scope = await this.scopeIds();
    const [pit, paye] = await Promise.all([this.idsFor(this.pitWhere, scope), this.idsFor(this.payeWhere, scope)]);
    return { pit: pit.length, paye: paye.length, configured: this.taxApp.isConfigured() };
  }

  private async rows(ids: string[]) {
    const out: any[] = [];
    for (let i = 0; i < ids.length; i += 1000) {
      const part = await this.prisma.taxpayer.findMany({ where: { id: { in: ids.slice(i, i + 1000) } } });
      const byId = new Map(part.map((p) => [p.id, p]));
      for (const id of ids.slice(i, i + 1000)) if (byId.has(id)) out.push(byId.get(id));
    }
    return out;
  }

  private ninOf(tp: any): string | null {
    return tp.ninEnc ? this.crypto.decrypt(tp.ninEnc) : null;
  }

  // ─── 1. Excel for the tax system ───────────────────────────────────────────
  async export(
    staff: { id: string; email?: string | null; firstName?: string | null; lastName?: string | null },
    opts: { kind?: HandoverKind; limit?: number } = {},
  ): Promise<{ buffer: Buffer; fileName: string; pit: number; paye: number }> {
    if (!(await this.pii.canRevealPii())) {
      throw new ForbiddenException('This list contains NINs. Your role needs an active elevated-access grant (or Super Admin) to download it.');
    }
    const kind = opts.kind ?? 'all';
    const limit = Math.min(TaxNetHandoverService.EXPORT_MAX, Math.max(1, opts.limit ?? TaxNetHandoverService.EXPORT_MAX));
    const scope = await this.scopeIds();
    const pitIds = kind === 'paye' ? [] : await this.idsFor(this.pitWhere, scope, limit);
    const payeIds = kind === 'pit' ? [] : await this.idsFor(this.payeWhere, scope, limit);
    const pitRows = await this.rows(pitIds);
    const payeRows = await this.rows(payeIds);

    const tenant = await this.prisma.tenant.findFirst({ select: { shortName: true } });
    const orgShort = tenant?.shortName || 'IRS';
    const officer = [staff.firstName, staff.lastName].filter(Boolean).join(' ') || staff.email || staff.id;
    const wb = new Workbook();
    const img = wb.addImage({ buffer: (await buildExcelWatermarkPng(orgShort, officer)) as any, extension: 'png' });
    const banner = `CONFIDENTIAL — ${orgShort} — Generated by ${officer} · ${new Date().toISOString()}`;

    const sheet = (name: string, title: string, headers: string[], textCols: number[], data: (string | null)[][]) => {
      const ws = wb.addWorksheet(name);
      ws.addBackgroundImage(img);
      const b = ws.addRow([banner]); b.font = { bold: true, color: { argb: 'FFB91C1C' } };
      ws.mergeCells(b.number, 1, b.number, headers.length);
      ws.addRow([title]).font = { bold: true, size: 14 };
      const h = ws.addRow(headers); h.font = { bold: true };
      textCols.forEach((c) => { ws.getColumn(c).numFmt = '@'; });
      for (const r of data) ws.addRow(r);
      headers.forEach((_, i) => { ws.getColumn(i + 1).width = i === 0 ? 38 : 20; });
    };

    const readme = wb.addWorksheet('Read me');
    readme.addBackgroundImage(img);
    [
      banner, '',
      'People and businesses FINDATA found earning money that are not registered in the State Tax System.',
      'Please register them through your normal registration process, then return this file with the numbers filled in:',
      '   • Sheet "PIT": fill the column "TIN (tax system fills in)" for every person or business you register.',
      '   • Sheet "PAYE": fill "PAYE number (tax system fills in)" (and the TIN if the company is new).',
      'Do NOT change the column "FINDATA ref" — FINDATA uses it to match each row. Leave a row blank if you did not register it.',
      'Anyone already in your system: please put their existing TIN in the same column so we can link them.',
      'No income or bank figures are in this file. It is confidential tax-administration data; do not forward it.',
    ].forEach((t, i) => { const r = readme.addRow([t]); if (i === 0) r.font = { bold: true, color: { argb: 'FFB91C1C' } }; });
    readme.getColumn(1).width = 120;

    const iso = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : '');
    sheet('PIT', 'Personal income tax — individuals and business names',
      [ID_SHEET_HEAD, 'Type', 'First name', 'Middle name', 'Last name', 'Date of birth', 'Business name', 'NIN', 'RC / business-name number', 'Phone', 'Email', 'Address', 'State', 'Sector', 'Nature of business', 'TIN (tax system fills in)'],
      [8, 9, 10, 16],
      pitRows.map((t) => [t.id, t.type === 'INDIVIDUAL' ? 'INDIVIDUAL' : 'BUSINESS_NAME', t.firstName, t.middleName, t.lastName, iso(t.dateOfBirth), t.businessName, this.ninOf(t), t.cacRcNumber, t.phone, t.email, t.address, t.stateOfResidence, t.sector, t.businessType, null]));
    sheet('PAYE', 'Staff PAYE — limited liability companies',
      [ID_SHEET_HEAD, 'Business name', 'RC number', 'TIN (if known)', 'Address', 'State', 'Sector', 'PAYE number (tax system fills in)', 'TIN (tax system fills in)'],
      [3, 4, 8, 9],
      payeRows.map((t) => [t.id, t.businessName, t.cacRcNumber, t.tinEnc ? this.crypto.decrypt(t.tinEnc) : null, t.address, t.stateOfResidence, t.sector, null, null]));

    const buffer = (await wb.xlsx.writeBuffer()) as unknown as Buffer;
    await this.audit.log({
      actorType: 'STAFF', actorId: staff.id, staffId: staff.id,
      action: 'EXPORT_UNREGISTERED_TAXNET', entity: 'Taxpayer', entityId: 'BATCH',
      afterJson: { pit: pitRows.length, paye: payeRows.length, kind },
    });
    return { buffer, fileName: `FINDATA-for-State-Tax-System-${new Date().toISOString().slice(0, 10)}.xlsx`, pit: pitRows.length, paye: payeRows.length };
  }

  // ─── 2. numbers the tax system sent back ───────────────────────────────────
  private async readSheet(file: { originalname?: string; buffer: Buffer }) {
    const wb = new Workbook();
    if (/\.csv$/i.test(file.originalname || '')) await wb.csv.read(Readable.from(file.buffer));
    else await wb.xlsx.load(file.buffer as any);
    const rows: { ref: string; tin: string; paye: string; where: string }[] = [];
    for (const ws of wb.worksheets) {
      let cRef = 0, cTin = 0, cPaye = 0, headerAt = 0;
      for (let r = 1; r <= Math.min(ws.rowCount, 12) && !headerAt; r++) {
        ws.getRow(r).eachCell((cell, c) => {
          const v = String(cell.value ?? '').trim().toLowerCase();
          if (v === ID_SHEET_HEAD.toLowerCase()) { cRef = c; headerAt = r; }
        });
        if (headerAt) ws.getRow(r).eachCell((cell, c) => {
          const v = String(cell.value ?? '').trim().toLowerCase();
          if (v.startsWith('paye number')) cPaye = c;
          else if (v.startsWith('tin') && !v.includes('if known')) cTin = c;
        });
      }
      if (!headerAt) continue;
      for (let r = headerAt + 1; r <= ws.rowCount; r++) {
        const row = ws.getRow(r);
        const txt = (c: number) => (c ? String(row.getCell(c).text ?? '').trim() : '');
        const ref = txt(cRef);
        if (!ref) continue;
        rows.push({ ref, tin: txt(cTin), paye: txt(cPaye), where: `${ws.name} row ${r}` });
      }
    }
    return rows;
  }

  async importReturned(
    staffId: string,
    file: { originalname?: string; buffer: Buffer },
    opts: { dryRun?: boolean } = {},
  ) {
    const rows = await this.readSheet(file);
    if (!rows.length) throw new BadRequestException('No rows found. Use the file downloaded from FINDATA — it must still have the "FINDATA ref" column.');
    if (rows.length > TaxNetHandoverService.EXPORT_MAX) throw new BadRequestException(`Too many rows (${rows.length}); the limit is ${TaxNetHandoverService.EXPORT_MAX}.`);

    const ids = [...new Set(rows.map((r) => r.ref))];
    const known = new Map<string, any>();
    for (let i = 0; i < ids.length; i += 1000) {
      for (const t of await this.prisma.taxpayer.findMany({ where: { id: { in: ids.slice(i, i + 1000) } }, select: { id: true, type: true, tinIndex: true, payeStatus: true } })) known.set(t.id, t);
    }
    const tinRows = rows.filter((r) => r.tin);
    const takenBy = new Map<string, string>();
    for (let i = 0; i < tinRows.length; i += 1000) {
      const idx = tinRows.slice(i, i + 1000).map((r) => this.crypto.blindIndex(r.tin)!);
      for (const t of await this.prisma.taxpayer.findMany({ where: { tinIndex: { in: idx } }, select: { id: true, tinIndex: true } })) takenBy.set(t.tinIndex!, t.id);
    }

    let tinsLinked = 0, payeSet = 0, skipped = 0, failed = 0;
    const errors: string[] = [];
    const seenTin = new Set<string>(); const seenRef = new Set<string>();
    const bad = (where: string, msg: string) => { failed += 1; if (errors.length < 50) errors.push(`${where}: ${msg}`); };

    for (const r of rows) {
      if (!r.tin && !r.paye) { skipped += 1; continue; } // tax system left it blank
      const tp = known.get(r.ref);
      if (!tp) { bad(r.where, 'no taxpayer with that FINDATA ref.'); continue; }
      if (seenRef.has(r.ref)) { bad(r.where, 'the same FINDATA ref appears twice.'); continue; }
      seenRef.add(r.ref);
      const data: Record<string, unknown> = {};
      let tinIndex: string | undefined;
      if (r.tin) {
        if (!TIN_RE.test(r.tin)) { bad(r.where, `"${r.tin}" does not look like a TIN.`); continue; }
        tinIndex = this.crypto.blindIndex(r.tin)!;
        if (tp.tinIndex) { bad(r.where, 'already has a TIN in FINDATA.'); continue; }
        if (seenTin.has(tinIndex) || (takenBy.has(tinIndex) && takenBy.get(tinIndex) !== r.ref)) { bad(r.where, 'that TIN is already held by another FINDATA record — review for a duplicate.'); continue; }
        seenTin.add(tinIndex);
        data.tinEnc = this.crypto.encrypt(r.tin); data.tinIndex = tinIndex; data.status = 'ACTIVE';
      }
      if (r.paye) {
        if (tp.type !== 'CORPORATE') { bad(r.where, 'a PAYE number applies to companies only.'); continue; }
        data.payeStatus = 'REGISTERED'; data.payeRegNumber = r.paye; data.payeVerifiedAt = new Date(); data.payeSource = 'TAX_APP_SYNC';
      }
      if (!opts.dryRun) {
        await this.prisma.taxpayer.update({ where: { id: r.ref }, data: data as any });
        await this.audit.log({
          actorType: 'STAFF', actorId: staffId, staffId,
          action: 'IMPORT_TAX_SYSTEM_NUMBER', entity: 'Taxpayer', entityId: r.ref,
          afterJson: { tin: !!r.tin, paye: !!r.paye, source: 'TAX_SYSTEM_FILE' },
        });
      }
      if (r.tin) tinsLinked += 1;
      if (r.paye) payeSet += 1;
    }
    return { rows: rows.length, tinsLinked, payeSet, skipped, failed, errors, dryRun: !!opts.dryRun };
  }

  // ─── 3. push to the tax system ─────────────────────────────────────────────
  private async linkTin(tp: any, tin: string, staffId: string, outcome: 'LINKED' | 'REGISTERED'): Promise<'ok' | 'duplicate'> {
    const tinIndex = this.crypto.blindIndex(tin)!;
    const clash = await this.prisma.taxpayer.findFirst({ where: { tinIndex, NOT: { id: tp.id } }, select: { id: true } });
    if (clash) return 'duplicate';
    await this.prisma.taxpayer.update({ where: { id: tp.id }, data: { tinEnc: this.crypto.encrypt(tin), tinIndex, status: 'ACTIVE' } });
    await this.audit.log({
      actorType: 'STAFF', actorId: staffId, staffId,
      action: 'REGISTER_TAXPAYER_TAXNET', entity: 'Taxpayer', entityId: tp.id,
      afterJson: { outcome, source: 'TAX_SYSTEM', via: 'PUSH' },
    });
    return 'ok';
  }

  async push(staffId: string, opts: { kind?: HandoverKind; limit?: number } = {}) {
    this.taxApp.assertConfigured();
    if (this.pushing) throw new BadRequestException('A send to the tax system is already running. Wait for it to finish.');
    const kind = opts.kind ?? 'all';
    const limit = Math.min(TaxNetHandoverService.PUSH_MAX, Math.max(1, opts.limit ?? TaxNetHandoverService.PUSH_DEFAULT));
    this.pushing = true;
    const sum = (): Record<string, number> => ({ candidates: 0, linked: 0, registered: 0, pending: 0, failed: 0 });
    const pit = sum(), paye = sum();
    let firstError: string | null = null;
    let aborted = false;
    const note = (e: unknown) => { firstError = firstError ?? ((e as any)?.message ?? 'failed'); aborted = true; };
    try {
      const scope = await this.scopeIds();
      if (kind !== 'paye') await this.pushPit(staffId, await this.rows(await this.idsFor(this.pitWhere, scope, limit)), pit, note);
      if (kind !== 'pit' && !aborted) {
        await this.pushPaye(staffId, await this.rows(await this.idsFor(this.payeWhere, scope, limit)), paye, note);
      }
    } finally { this.pushing = false; }

    await this.audit.log({
      actorType: 'STAFF', actorId: staffId, staffId,
      action: 'PUSH_UNREGISTERED_TAXNET', entity: 'Taxpayer', entityId: 'BATCH',
      afterJson: { kind, limit, pit, paye, firstError },
    });
    return { pit, paye, firstError };
  }

  private async pushPit(staffId: string, rows: any[], tally: Record<string, number>, note: (e: unknown) => void) {
    tally.candidates = rows.length;
    for (let i = 0; i < rows.length; i += TaxAppClient.BULK_MAX) {
      const chunk = rows.slice(i, i + TaxAppClient.BULK_MAX);
      const nin = new Map(chunk.map((t) => [t.id, this.ninOf(t)]));
      let unresolved = chunk.length; // rows of this chunk not yet answered, for an honest failure count
      try {
        const found = await this.taxApp.lookupBulk(chunk.map((t) => ({ ref: t.id, nin: nin.get(t.id), rcNumber: nin.get(t.id) ? null : t.cacRcNumber })));
        const toRegister: { tp: any; input: TaxAppRegisterTaxpayerInput }[] = [];
        for (const t of chunk) {
          const a = found.get(t.id);
          if (!a) { tally.failed += 1; continue; }              // no answer is NOT "not registered"
          if (a.found && a.tin) {
            (await this.linkTin(t, a.tin, staffId, 'LINKED')) === 'ok' ? (tally.linked += 1) : (tally.failed += 1);
          } else toRegister.push({ tp: t, input: toRegistrationInput(t, nin.get(t.id) ?? null) });
        }
        unresolved = toRegister.length;
        if (toRegister.length) {
          const res = await this.taxApp.registerTaxpayersBulk(toRegister.map((x) => x.input));
          for (const { tp } of toRegister) {
            const r = res.get(tp.id);
            if (!r || r.status === 'ERROR') tally.failed += 1;
            else if (r.status === 'PENDING_APPROVAL') tally.pending += 1;
            else {
              // the only other answer is ALREADY_REGISTERED, with the existing TIN: link it. A new request is never
              // answered with a TIN, because a KIRS officer has to approve it first.
              const done = await this.linkTin(tp, r.tin!, staffId, 'LINKED');
              if (done !== 'ok') tally.failed += 1; else tally.linked += 1;
            }
          }
        }
      } catch (e) {
        note(e);
        tally.failed += unresolved; // the tax system is unreachable or refused the batch: stop, apply nothing further
        this.logger.warn(`push (PIT) stopped: ${(e as Error).message}`);
        return;
      }
    }
  }

  private async pushPaye(staffId: string, rows: any[], tally: Record<string, number>, note: (e: unknown) => void) {
    tally.candidates = rows.length;
    for (let i = 0; i < rows.length; i += TaxAppClient.BULK_MAX) {
      const chunk = rows.slice(i, i + TaxAppClient.BULK_MAX);
      try {
        const res = await this.taxApp.registerPayeBulk(chunk.map((t) => ({
          businessName: t.businessName, rcNumber: t.cacRcNumber, tin: t.tinEnc ? this.crypto.decrypt(t.tinEnc) : null, sourceCaseId: t.id,
          address: t.address, phone: t.phone, email: t.email, state: t.stateOfResidence, sector: t.sector, natureOfBusiness: t.businessType,
          lgaCode: t.lgaCode, estimatedEmployees: t.estimatedEmployees, city: t.city,
        })));
        for (const t of chunk) {
          const r = res.get(t.id);
          if (r?.status === 'PENDING_APPROVAL') { tally.pending += 1; continue; }   // waiting for a KIRS officer: no number yet
          if (!r?.ok || !r.payeRegNumber) { tally.failed += 1; continue; }
          await this.prisma.taxpayer.update({
            where: { id: t.id },
            data: { payeStatus: 'REGISTERED', payeRegNumber: r.payeRegNumber, payeVerifiedAt: new Date(), payeSource: 'TAX_APP_SYNC' },
          });
          await this.audit.log({
            actorType: 'STAFF', actorId: staffId, staffId,
            action: 'REGISTER_PAYE', entity: 'Taxpayer', entityId: t.id,
            afterJson: { payeRegNumber: r.payeRegNumber, employerId: r.employerId ?? null, source: 'TAX_SYSTEM', via: 'PUSH' },
          });
          tally.registered += 1;
        }
      } catch (e) {
        note(e);
        tally.failed += chunk.length;
        this.logger.warn(`push (PAYE) stopped: ${(e as Error).message}`);
        return;
      }
    }
  }
}
