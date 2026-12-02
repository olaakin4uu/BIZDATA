import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../../common/services/audit.service';
import { CryptoService } from '../../common/services/crypto.service';
import { TaxAppClient, type TaxAppTaxpayer } from '../tax-app/tax-app.client';

/**
 * What the State Tax System says about each taxpayer FINDATA holds.
 *
 * FINDATA's "Captured" only means it holds a TIN that a bank or insurer reported. This reads the tax system's whole
 * registry (GET /taxpayers, a page at a time, frozen at one moment with updatedUntil=<asOf>) and matches it to FINDATA's
 * taxpayers by TIN, NIN and RC number. It changes nothing in the tax system and no TIN in FINDATA: it only records a
 * finding per taxpayer, for staff to act on.
 *
 * The registry is trusted only if it was read in full: the number of records read must equal what /sync/manifest says
 * the tax system holds at that moment. A short read changes nothing, so a partial registry can never mark a real TIN
 * as "not in KIRS".
 */
export type KirsResult =
  | 'CONFIRMED'            // the tax system holds this TIN (and it is not a different person's NIN)
  | 'CONFIRMED_FEDERAL'    // FINDATA's TIN is the federal TIN the tax system holds for this taxpayer: its own TIN can be linked
  | 'TIN_SUPERSEDED'       // FINDATA's TIN is an earlier TIN of this taxpayer: the tax system now holds a newer one
  | 'TIN_HOLDS_NIN'        // the number FINDATA saved as a TIN is really this person's NIN: the tax system's TIN can be linked
  | 'TIN_MISMATCH'         // the tax system holds a different TIN for the same person, or this TIN under a different NIN
  | 'TIN_DELETED_IN_KIRS'  // the tax system marks this TIN deleted
  | 'NIN_MATCH'            // no TIN here, but the tax system has this NIN: its TIN can be linked
  | 'RC_MATCH'             // the same for a company, by RC number
  | 'TIN_NOT_IN_KIRS'      // FINDATA holds a number that is none of the tax system's TINs, federal TINs, earlier TINs or NINs
  | 'NOT_FOUND';           // no TIN here, and the tax system has neither the NIN nor the RC number

export interface Finding { result: KirsResult; kirsStatus: string | null; kirsTaxpayerId: string | null; kirsTin: string | null }

const RANK: Record<string, number> = {
  CONFIRMED: 6, CONFIRMED_FEDERAL: 5, TIN_MISMATCH: 4, TIN_SUPERSEDED: 4, TIN_DELETED_IN_KIRS: 3, TIN_HOLDS_NIN: 3, NIN_MATCH: 2, RC_MATCH: 2,
};
/** Findings that carry the tax system's own TIN (kept encrypted) so it can be linked. */
const CARRIES_KIRS_TIN = new Set(['NIN_MATCH', 'RC_MATCH', 'TIN_MISMATCH', 'CONFIRMED_FEDERAL', 'TIN_SUPERSEDED', 'TIN_HOLDS_NIN']);

/**
 * FINDATA keeps a TIN exactly as the provider wrote it (dashes, spaces and all) and looks it up by a hash of that text, so
 * one TIN has to be tried in the spellings it is likely to have been written in.
 */
export function tinVariants(v: unknown): string[] {
  const raw = String(v ?? '').trim();
  if (!raw) return [];
  const out = new Set<string>([raw, raw.toUpperCase()]);
  const digits = raw.replace(/[^0-9]/g, '');
  if (digits) {
    out.add(digits);
    if (digits.length === 12) { out.add(`${digits.slice(0, 8)}-${digits.slice(8)}`); out.add(digits.slice(0, 8)); }
    if (digits.length === 14) out.add(`${digits.slice(0, 10)}-${digits.slice(10)}`);
    if (digits.length === 17) out.add(`${digits.slice(0, 13)}-${digits.slice(13)}`);
    if (digits.length <= 8) { out.add(digits.replace(/^0+(?=\d)/, '')); out.add(digits.padStart(8, '0')); }
    const head = /^(\d{7,13})-?0001$/.exec(raw.replace(/\s/g, ''));      // the "-0001" head-office suffix
    if (head) out.add(head[1]);
  }
  return [...out].filter(Boolean);
}

/** RC numbers are written "RC1804528", "1804528", "RC 01804528"...: compare the digits, without the RC and without leading zeros. */
export function normaliseRc(v: unknown): string {
  return String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^RC/, '').replace(/^0+/, '');
}

const ENSURE_SQL = [
  `CREATE TABLE IF NOT EXISTS "taxpayer_kirs_checks" (
     "taxpayerId" TEXT NOT NULL, "result" TEXT NOT NULL, "kirsStatus" TEXT, "kirsTaxpayerId" TEXT, "kirsTinEnc" TEXT,
     "runId" TEXT NOT NULL, "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
     CONSTRAINT "taxpayer_kirs_checks_pkey" PRIMARY KEY ("taxpayerId"))`,
  `CREATE INDEX IF NOT EXISTS "taxpayer_kirs_checks_result_idx" ON "taxpayer_kirs_checks"("result")`,
  `CREATE TABLE IF NOT EXISTS "kirs_lgas" ("code" TEXT NOT NULL, "name" TEXT NOT NULL, "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "kirs_lgas_pkey" PRIMARY KEY ("code"))`,
  `CREATE TABLE IF NOT EXISTS "tax_system_sync_runs" (
     "id" TEXT NOT NULL, "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "finishedAt" TIMESTAMP(3),
     "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "status" TEXT NOT NULL, "startedBy" TEXT, "asOf" TEXT,
     "expectedRecords" INTEGER, "recordsRead" INTEGER NOT NULL DEFAULT 0, "pagesRead" INTEGER NOT NULL DEFAULT 0,
     "summary" JSONB, "error" TEXT, CONSTRAINT "tax_system_sync_runs_pkey" PRIMARY KEY ("id"))`,
];
const STALE_MS = 5 * 60_000;

@Injectable()
export class TaxSystemSyncService {
  private readonly logger = new Logger(TaxSystemSyncService.name);
  private running = false;
  /** Replaceable in tests. */
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms));

  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
    private crypto: CryptoService,
    private taxApp: TaxAppClient,
  ) {}

  private async ensureTables(): Promise<void> {
    for (const sql of ENSURE_SQL) await this.prisma.$executeRawUnsafe(sql);
  }

  /** Starts a run in the background and returns at once. Only one run at a time. */
  async start(staffId?: string): Promise<{ runId: string }> {
    this.taxApp.assertConfigured();
    await this.ensureTables();
    await this.prisma.$executeRawUnsafe(
      `UPDATE "tax_system_sync_runs" SET "status" = 'INTERRUPTED', "finishedAt" = now(), "error" = 'No sign of life for 5 minutes: the server was probably restarted.'
        WHERE "status" = 'RUNNING' AND "heartbeatAt" < now() - interval '5 minutes'`,
    );
    const live = await this.prisma.$queryRawUnsafe<{ id: string }[]>(`SELECT "id" FROM "tax_system_sync_runs" WHERE "status" = 'RUNNING' LIMIT 1`);
    if (this.running || live.length) throw new ConflictException('A confirmation run is already in progress.');

    const runId = (await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `INSERT INTO "tax_system_sync_runs" ("id", "status", "startedBy") VALUES (gen_random_uuid()::text, 'RUNNING', $1) RETURNING "id"`, staffId ?? null,
    ))[0].id;
    this.running = true;
    void this.run(runId, staffId).finally(() => { this.running = false; });
    return { runId };
  }

  /** The Kano LGAs as the tax system numbers them, learned from its own registry (every record carries lgaCode and lgaName). */
  async listLgas(): Promise<{ code: string; name: string }[]> {
    try {
      await this.ensureTables();
      return await this.prisma.$queryRawUnsafe<{ code: string; name: string }[]>(
        `SELECT "code", "name" FROM "kirs_lgas" ORDER BY lower("name"), "code"`,
      );
    } catch {
      return [];
    }
  }

  private async saveLgas(lgas: Map<string, string>): Promise<void> {
    if (!lgas.size) return;
    const codes = [...lgas.keys()];
    await this.prisma.$executeRawUnsafe(
      `INSERT INTO "kirs_lgas" ("code", "name", "seenAt") SELECT a, b, now() FROM unnest($1::text[], $2::text[]) AS t(a, b)
       ON CONFLICT ("code") DO UPDATE SET "name" = EXCLUDED."name", "seenAt" = now()`,
      codes, codes.map((c) => lgas.get(c)!),
    );
  }

  /** The latest run and what the findings add up to. */
  async status() {
    try {
      await this.ensureTables();
      await this.prisma.$executeRawUnsafe(
        `UPDATE "tax_system_sync_runs" SET "status" = 'INTERRUPTED', "finishedAt" = now(), "error" = 'No sign of life for 5 minutes: the server was probably restarted.'
          WHERE "status" = 'RUNNING' AND "heartbeatAt" < now() - interval '5 minutes'`,
      );
      const run = (await this.prisma.$queryRawUnsafe<any[]>(`SELECT * FROM "tax_system_sync_runs" ORDER BY "startedAt" DESC LIMIT 1`))[0] ?? null;
      const counts = await this.prisma.$queryRawUnsafe<{ result: string; n: number }[]>(
        `SELECT "result", count(*)::int AS n FROM "taxpayer_kirs_checks" GROUP BY "result"`,
      );
      const lastDone = (await this.prisma.$queryRawUnsafe<{ checkedAt: Date }[]>(`SELECT max("checkedAt") AS "checkedAt" FROM "taxpayer_kirs_checks"`))[0]?.checkedAt ?? null;
      return {
        configured: this.taxApp.isConfigured(),
        run: run && {
          id: run.id, status: run.status, startedAt: run.startedAt, finishedAt: run.finishedAt, expectedRecords: run.expectedRecords,
          recordsRead: run.recordsRead, pagesRead: run.pagesRead, error: run.error,
        },
        counts: Object.fromEntries(counts.map((c) => [c.result, c.n])) as Record<string, number>,
        checkedAt: lastDone,
      };
    } catch (e: any) {
      return { configured: this.taxApp.isConfigured(), run: null, counts: {}, checkedAt: null, error: e?.message ?? 'unavailable' };
    }
  }

  // ───────────────────────────────────────────────────────────── the run

  private async setRun(runId: string, fields: Record<string, unknown>): Promise<void> {
    const keys = Object.keys(fields);
    const sets = keys.map((k, i) => `"${k}" = $${i + 2}${k === 'summary' ? '::jsonb' : ''}`).join(', ');
    await this.prisma.$executeRawUnsafe(
      `UPDATE "tax_system_sync_runs" SET ${sets}, "heartbeatAt" = now() WHERE "id" = $1`, runId, ...keys.map((k) => (k === 'summary' ? JSON.stringify(fields[k]) : fields[k])),
    );
  }

  private async fetchPage(asOf: string, cursor: string | undefined) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.taxApp.listTaxpayers({ updatedUntil: asOf, ...(cursor ? { cursor } : {}) });
      } catch (e: any) {
        const wait = /try again in (\d+) seconds/.exec(String(e?.message))?.[1];
        const limited = /limiting requests/.test(String(e?.message));
        if ((wait || limited) && attempt < 6) { await this.sleep(Math.min(wait ? Number(wait) : 30, 120) * 1000); continue; }
        throw e;
      }
    }
  }

  /** @internal exposed for tests */
  async run(runId: string, staffId?: string): Promise<void> {
    try {
      const manifest = await this.taxApp.getSyncManifest();
      const expected = manifest.taxpayers?.records;
      if (typeof expected !== 'number') throw new Error('The tax system did not report a taxpayer count for this sign-in: it may not hold the taxpayers.read permission.');
      await this.setRun(runId, { asOf: manifest.asOf, expectedRecords: expected });

      const findings = new Map<string, Finding>();
      const lgas = new Map<string, string>();
      const byRc = await this.loadRcMap();
      let cursor: string | undefined; let read = 0; let pages = 0;
      for (;;) {
        const page = await this.fetchPage(manifest.asOf, cursor);
        pages += 1; read += page.data.length;
        for (const r of page.data) {
          if (r.lgaCode !== undefined && r.lgaCode !== null && String(r.lgaCode).trim() !== '' && r.lgaName && (!lgas.has(String(r.lgaCode)) || !lgas.get(String(r.lgaCode)))) {
            lgas.set(String(r.lgaCode).trim(), String(r.lgaName).trim());
          }
        }
        await this.matchPage(page.data, findings, byRc);
        await this.setRun(runId, { recordsRead: read, pagesRead: pages });
        if (!page.meta.hasMore) break;
        if (!page.meta.nextCursor || page.meta.nextCursor === cursor) throw new Error('The tax system said there is more but gave no new cursor; stopped.');
        cursor = page.meta.nextCursor;
      }

      if (read !== expected) {
        await this.setRun(runId, { status: 'INCOMPLETE', finishedAt: new Date(), error: `Read ${read.toLocaleString()} of the ${expected.toLocaleString()} records the tax system holds, so nothing was recorded.` });
        return;
      }
      const summary = await this.record(runId, findings);
      await this.saveLgas(lgas);
      await this.setRun(runId, { status: 'COMPLETE', finishedAt: new Date(), summary });
      await this.audit.log({
        actorType: 'STAFF', actorId: staffId, staffId, action: 'CONFIRM_AGAINST_TAX_SYSTEM', entity: 'TaxSystem', entityId: runId,
        afterJson: { recordsRead: read, ...summary },
      });
    } catch (e: any) {
      this.logger.warn(`Confirmation run ${runId} stopped: ${e?.message}`);
      await this.setRun(runId, { status: 'FAILED', finishedAt: new Date(), error: String(e?.message ?? 'failed').slice(0, 500) }).catch(() => undefined);
    }
  }

  /** Every FINDATA company with an RC number, by its digits. Read once per run: RC numbers cannot be looked up by an index. */
  async loadRcMap(): Promise<Map<string, { id: string; tinIndex: string | null; ninIndex: string | null; cacRcNumber: string | null }[]>> {
    const rows = await this.prisma.$queryRawUnsafe<{ id: string; tinIndex: string | null; ninIndex: string | null; cacRcNumber: string | null }[]>(
      `SELECT id, "tinIndex", "ninIndex", "cacRcNumber" FROM taxpayers WHERE "cacRcNumber" IS NOT NULL AND "cacRcNumber" <> ''`,
    );
    const map = new Map<string, typeof rows>();
    for (const x of rows) { const k = normaliseRc(x.cacRcNumber); if (k) map.set(k, [...(map.get(k) ?? []), x]); }
    return map;
  }

  /** Matches one page of the tax system's registry to FINDATA's taxpayers and keeps the strongest finding for each. */
  async matchPage(
    records: TaxAppTaxpayer[], findings: Map<string, Finding>,
    byRcGiven?: Map<string, { id: string; tinIndex: string | null; ninIndex: string | null; cacRcNumber: string | null }[]>,
  ): Promise<void> {
    const byRc = byRcGiven ?? await this.loadRcMap();
    const idx = (v?: string | null) => (v ? this.crypto.blindIndex(String(v).trim()) : null);
    // every number the tax system holds for a record that FINDATA might have saved as the TIN, with where it came from
    type Source = 'tin' | 'jtb' | 'prev' | 'nin';
    const ORDER: Source[] = ['tin', 'jtb', 'prev', 'nin'];
    const candidates = new Map<TaxAppTaxpayer, { index: string; source: Source }[]>();
    const tinIdx = new Set<string>(); const ninIdx = new Set<string>();
    for (const r of records) {
      const list: { index: string; source: Source }[] = [];
      const add = (value: unknown, source: Source) => {
        for (const variant of tinVariants(value)) { const i = idx(variant); if (i) { list.push({ index: i, source }); tinIdx.add(i); } }
      };
      add(r.tin, 'tin');
      if (!r.deleted) {
        add(r.jtbTin, 'jtb');
        for (const p of r.previousTins ?? []) add(p, 'prev');
        add(r.nin, 'nin');                                  // a NIN that was saved in the TIN field
        const n = idx(r.nin); if (n) ninIdx.add(n);
      }
      candidates.set(r, list);
    }
    const rows = tinIdx.size || ninIdx.size
      ? await this.prisma.$queryRawUnsafe<{ id: string; tinIndex: string | null; ninIndex: string | null; cacRcNumber: string | null }[]>(
          `SELECT id, "tinIndex", "ninIndex", "cacRcNumber" FROM taxpayers WHERE "tinIndex" = ANY($1::text[]) OR "ninIndex" = ANY($2::text[])`,
          [...tinIdx], [...ninIdx],
        )
      : [];
    const byTin = new Map(rows.filter((x) => x.tinIndex).map((x) => [x.tinIndex!, x]));
    const byNin = new Map(rows.filter((x) => x.ninIndex).map((x) => [x.ninIndex!, x]));

    const keep = (id: string, f: Finding) => {
      const cur = findings.get(id);
      if (!cur || (RANK[f.result] ?? 0) > (RANK[cur.result] ?? 0)) findings.set(id, f);
    };
    for (const r of records) {
      const base = { kirsStatus: r.status ?? null, kirsTaxpayerId: r.id ?? null, kirsTin: r.tin ?? null };
      // which of the tax system's numbers for this record is the one FINDATA holds as a TIN?
      let hit: { row: (typeof rows)[number]; source: Source } | undefined;
      for (const source of ORDER) {
        const found = (candidates.get(r) ?? []).filter((c) => c.source === source).map((c) => byTin.get(c.index)).find(Boolean);
        if (found) { hit = { row: found, source }; break; }
      }
      if (r.deleted) {
        if (hit) keep(hit.row.id, { result: 'TIN_DELETED_IN_KIRS', ...base });
        continue;
      }
      if (hit) {
        const ninI = idx(r.nin);
        const sameNin = hit.source === 'nin' || !ninI || !hit.row.ninIndex || ninI === hit.row.ninIndex;
        const result: KirsResult = !sameNin ? 'TIN_MISMATCH'
          : hit.source === 'tin' ? 'CONFIRMED' : hit.source === 'jtb' ? 'CONFIRMED_FEDERAL' : hit.source === 'prev' ? 'TIN_SUPERSEDED' : 'TIN_HOLDS_NIN';
        keep(hit.row.id, { result, ...base });
        continue;
      }
      const ninI = idx(r.nin);
      const ninHit = ninI ? byNin.get(ninI) : undefined;
      if (ninHit) {
        // FINDATA holds this person's NIN but no TIN (link it) or a different TIN (review it)
        keep(ninHit.id, { result: ninHit.tinIndex ? 'TIN_MISMATCH' : 'NIN_MATCH', ...base });
        continue;
      }
      for (const x of byRc.get(normaliseRc(r.rcNumber ?? r.cacNumber)) ?? []) {
        keep(x.id, { result: x.tinIndex ? 'TIN_MISMATCH' : 'RC_MATCH', ...base });
      }
    }
  }

  /** Writes a finding for every FINDATA taxpayer that holds a TIN, NIN or RC number; returns what they add up to. */
  async record(runId: string, findings: Map<string, Finding>): Promise<Record<string, number>> {
    const summary: Record<string, number> = {};
    let after = '';
    for (;;) {
      const batch = await this.prisma.$queryRawUnsafe<{ id: string; tinIndex: string | null; ninIndex: string | null; cacRcNumber: string | null }[]>(
        `SELECT id, "tinIndex", "ninIndex", "cacRcNumber" FROM taxpayers
          WHERE id > $1 AND ("tinIndex" IS NOT NULL OR "ninIndex" IS NOT NULL OR "cacRcNumber" IS NOT NULL) ORDER BY id LIMIT 1000`, after,
      );
      if (!batch.length) break;
      const ids: string[] = []; const results: string[] = []; const sts: (string | null)[] = []; const kids: (string | null)[] = []; const tins: (string | null)[] = [];
      for (const t of batch) {
        const f: Finding = findings.get(t.id) ?? { result: t.tinIndex ? 'TIN_NOT_IN_KIRS' : 'NOT_FOUND', kirsStatus: null, kirsTaxpayerId: null, kirsTin: null };
        summary[f.result] = (summary[f.result] ?? 0) + 1;
        ids.push(t.id); results.push(f.result); sts.push(f.kirsStatus); kids.push(f.kirsTaxpayerId);
        // the tax system's TIN is kept (encrypted) only where FINDATA has none, or a different one
        tins.push(f.kirsTin && CARRIES_KIRS_TIN.has(f.result) ? this.crypto.encrypt(f.kirsTin) : null);
      }
      await this.prisma.$executeRawUnsafe(
        `INSERT INTO "taxpayer_kirs_checks" ("taxpayerId", "result", "kirsStatus", "kirsTaxpayerId", "kirsTinEnc", "runId", "checkedAt")
         SELECT a, b, c, d, e, $6, now() FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[]) AS t(a, b, c, d, e)
         ON CONFLICT ("taxpayerId") DO UPDATE SET "result" = EXCLUDED."result", "kirsStatus" = EXCLUDED."kirsStatus",
           "kirsTaxpayerId" = EXCLUDED."kirsTaxpayerId", "kirsTinEnc" = EXCLUDED."kirsTinEnc", "runId" = EXCLUDED."runId", "checkedAt" = now()`,
        ids, results, sts, kids, tins, runId,
      );
      after = batch[batch.length - 1].id;
    }
    // findings from older runs that no longer apply (the taxpayer lost its identifiers, or was removed)
    await this.prisma.$executeRawUnsafe(`DELETE FROM "taxpayer_kirs_checks" WHERE "runId" <> $1`, runId);
    return summary;
  }
}
