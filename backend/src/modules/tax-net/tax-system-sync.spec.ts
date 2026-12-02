import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { TaxSystemSyncService, normaliseRc } from './tax-system-sync.service';

/**
 * Confirming FINDATA's taxpayers against the State Tax System's registry. The registry is trusted only if it was read in
 * full; otherwise nothing is recorded, so a partial read can never mark a real TIN as "not in KIRS".
 */
describe('TaxSystemSyncService', () => {
  type Row = { id: string; tinIndex: string | null; ninIndex: string | null; cacRcNumber: string | null };
  let lgas: Record<string, string>; let rows: Row[]; let written: Record<string, { result: string; status: string | null; tin: string | null }>; let runs: any[]; let deletes: number;
  let svc: TaxSystemSyncService; let client: any; let audit: { log: jest.Mock };
  let existingRunning: boolean;

  const idx = (v: string) => `idx:${v}`;
  const rec = (o: any) => ({ id: o.id ?? o.tin, deleted: false, updatedAt: '2026-12-01T00:00:00.000000Z', status: 'ACTIVE', ...o });
  const page = (data: any[], more = false, next: string | null = null) => ({ data, meta: { count: data.length, hasMore: more, nextCursor: next, asOf: 'A' } });

  // a tiny stand-in for the database that understands exactly the statements the service sends
  const prisma: any = {
    $executeRawUnsafe: jest.fn(async (sql: string, ...p: any[]) => {
      if (/INSERT INTO "taxpayer_kirs_checks"/.test(sql)) {
        const [ids, results, sts, , tins] = p;
        ids.forEach((id: string, i: number) => { written[id] = { result: results[i], status: sts[i], tin: tins[i] }; });
      } else if (/INSERT INTO "kirs_lgas"/.test(sql)) {
        const [codes, names] = p;
        codes.forEach((c: string, i: number) => { lgas[c] = names[i]; });
      } else if (/DELETE FROM "taxpayer_kirs_checks"/.test(sql)) deletes += 1;
      else if (/UPDATE "tax_system_sync_runs" SET "status" = 'INTERRUPTED'/.test(sql)) return 0;
      else if (/UPDATE "tax_system_sync_runs" SET/.test(sql)) {
        const m = /SET (.*), "heartbeatAt"/.exec(sql)![1];
        const fields = m.split(', ').map((s) => /"(\w+)"/.exec(s)![1]);
        const upd: any = {}; fields.forEach((f, i) => { upd[f] = p[i + 1]; });
        runs.push(upd);
      }
      return 0;
    }),
    $queryRawUnsafe: jest.fn(async (sql: string, ...p: any[]) => {
      if (/FROM taxpayers\s+WHERE "tinIndex" = ANY/.test(sql)) {
        const [t, n] = p as string[][];
        return rows.filter((x) => (x.tinIndex && t.includes(x.tinIndex)) || (x.ninIndex && n.includes(x.ninIndex)));
      }
      if (/FROM taxpayers WHERE "cacRcNumber" IS NOT NULL/.test(sql)) return rows.filter((x) => x.cacRcNumber);
      if (/FROM "kirs_lgas"/.test(sql)) return [{ code: '21', name: 'Fagge' }];
      if (/FROM taxpayers\s+WHERE id > \$1/.test(sql)) return rows.filter((x) => x.id > p[0] && (x.tinIndex || x.ninIndex || x.cacRcNumber)).sort((a, b) => (a.id < b.id ? -1 : 1));
      if (/FROM "tax_system_sync_runs" WHERE "status" = 'RUNNING'/.test(sql)) return existingRunning ? [{ id: 'old' }] : [];
      if (/INSERT INTO "tax_system_sync_runs"/.test(sql)) return [{ id: 'run-1' }];
      return [];
    }),
  };
  const crypto: any = { blindIndex: (v: string) => idx(v), encrypt: (v: string) => `enc:${v}` };

  beforeEach(() => {
    process.env.TAX_APP_BASE_URL = 'https://tax.example/api/partner/v1';
    rows = [
      { id: 't1', tinIndex: idx('T-1'), ninIndex: idx('N-1'), cacRcNumber: null },        // in KIRS, same TIN and NIN
      { id: 't2', tinIndex: idx('T-2'), ninIndex: idx('N-2'), cacRcNumber: null },        // KIRS has T-2 under another NIN
      { id: 't3', tinIndex: null, ninIndex: idx('N-3'), cacRcNumber: null },              // NIN only, KIRS has it with a TIN
      { id: 't4', tinIndex: idx('T-4'), ninIndex: idx('N-4'), cacRcNumber: null },        // KIRS has N-4 with another TIN
      { id: 't5', tinIndex: null, ninIndex: null, cacRcNumber: 'RC0001804528' },          // company: stored with zeros
      { id: 't6', tinIndex: idx('T-6'), ninIndex: null, cacRcNumber: null },              // TIN the registry does not hold
      { id: 't7', tinIndex: null, ninIndex: idx('N-7'), cacRcNumber: null },              // NIN the registry does not hold
      { id: 't8', tinIndex: idx('T-8'), ninIndex: null, cacRcNumber: null },              // KIRS marks it deleted
      { id: 't9', tinIndex: null, ninIndex: null, cacRcNumber: null },                    // no identifiers at all
    ];
    written = {}; runs = []; deletes = 0; existingRunning = false; lgas = {};
    audit = { log: jest.fn() };
    client = {
      isConfigured: jest.fn(() => true), assertConfigured: jest.fn(),
      getSyncManifest: jest.fn(async () => ({ asOf: 'A', taxpayers: { records: 7, deleted: 1, active: 6, latestUpdatedAt: null } })),
      listTaxpayers: jest.fn(),
    };
    svc = new TaxSystemSyncService(prisma, audit as any, crypto, client);
    svc.sleep = jest.fn(async () => undefined);
    prisma.$executeRawUnsafe.mockClear(); prisma.$queryRawUnsafe.mockClear();
  });
  afterEach(() => { delete process.env.TAX_APP_BASE_URL; });

  const registry = [
    rec({ tin: 'T-1', nin: 'N-1', type: 'INDIVIDUAL' }),
    rec({ tin: 'T-2', nin: 'N-OTHER', type: 'INDIVIDUAL' }),
    rec({ tin: 'T-3', nin: 'N-3', type: 'INDIVIDUAL', status: 'DORMANT' }),
    rec({ tin: 'T-4-DIFFERENT', nin: 'N-4', type: 'INDIVIDUAL' }),
    rec({ tin: 'T-5', rcNumber: 'RC1804528', type: 'CORPORATE' }),
    rec({ id: 'k8', tin: 'T-8', deleted: true }),
    rec({ tin: 'T-UNRELATED', nin: 'N-UNRELATED' }),
  ];

  it('compares RC numbers by their digits, however they are written', () => {
    expect(normaliseRc('RC0001804528')).toBe('1804528');
    expect(normaliseRc('rc 1804528')).toBe('1804528');
    expect(normaliseRc('1804528')).toBe('1804528');
    expect(normaliseRc('RC-1804528')).toBe('1804528');
    expect(normaliseRc('')).toBe('');
  });

  it('finds each case: confirmed, other NIN, link a TIN, different TIN, company by RC number, deleted', async () => {
    const f = new Map();
    await svc.matchPage(registry, f);
    expect(f.get('t1')).toMatchObject({ result: 'CONFIRMED', kirsStatus: 'ACTIVE' });
    expect(f.get('t2')).toMatchObject({ result: 'TIN_MISMATCH' });
    expect(f.get('t3')).toMatchObject({ result: 'NIN_MATCH', kirsTin: 'T-3', kirsStatus: 'DORMANT' });
    expect(f.get('t4')).toMatchObject({ result: 'TIN_MISMATCH', kirsTin: 'T-4-DIFFERENT' });
    expect(f.get('t5')).toMatchObject({ result: 'RC_MATCH', kirsTin: 'T-5' });
    expect(f.get('t8')).toMatchObject({ result: 'TIN_DELETED_IN_KIRS' });
    expect(f.has('t6')).toBe(false); expect(f.has('t7')).toBe(false); expect(f.has('t9')).toBe(false);
  });

  it('keeps the strongest finding when the registry holds the same person twice', async () => {
    const f = new Map();
    await svc.matchPage([rec({ tin: 'T-X', nin: 'N-3' }), rec({ tin: 'T-1', nin: 'N-1' })], f);      // N-3 -> NIN_MATCH
    await svc.matchPage([rec({ tin: 'T-1', nin: 'N-1' }), rec({ id: 'dup', tin: 'T-1', deleted: true })], f);   // same TIN: deleted must not beat confirmed
    expect(f.get('t1')?.result).toBe('CONFIRMED');
    expect(f.get('t3')?.result).toBe('NIN_MATCH');
  });

  it('a full read records a finding for every taxpayer that holds an identifier, and nothing for the rest', async () => {
    client.listTaxpayers.mockResolvedValueOnce(page(registry.slice(0, 4), true, 'c1')).mockResolvedValueOnce(page(registry.slice(4), false));
    await svc.run('run-1', 's1');
    expect(client.listTaxpayers).toHaveBeenNthCalledWith(1, { updatedUntil: 'A' });
    expect(client.listTaxpayers).toHaveBeenNthCalledWith(2, { updatedUntil: 'A', cursor: 'c1' });
    expect(Object.fromEntries(Object.entries(written).map(([k, v]) => [k, v.result]))).toEqual({
      t1: 'CONFIRMED', t2: 'TIN_MISMATCH', t3: 'NIN_MATCH', t4: 'TIN_MISMATCH', t5: 'RC_MATCH',
      t6: 'TIN_NOT_IN_KIRS', t7: 'NOT_FOUND', t8: 'TIN_DELETED_IN_KIRS',
    });
    expect(written.t9).toBeUndefined();
    expect(written.t3.tin).toBe('enc:T-3');                 // the tax system's TIN is kept encrypted, only where FINDATA has none or another
    expect(written.t1.tin).toBeNull();
    expect(deletes).toBe(1);
    expect(runs.some((r) => r.status === 'COMPLETE')).toBe(true);
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'CONFIRM_AGAINST_TAX_SYSTEM' }));
  });

  it('a short read records NOTHING (so no real TIN is ever marked "not in KIRS")', async () => {
    client.listTaxpayers.mockResolvedValueOnce(page(registry.slice(0, 5), false));          // 5 of the 7 the tax system says it holds
    await svc.run('run-1', 's1');
    expect(written).toEqual({});
    const last = runs[runs.length - 1];
    expect(last.status).toBe('INCOMPLETE'); expect(last.error).toMatch(/Read 5 of the 7/);
  });

  it('a failure part-way records nothing and says why', async () => {
    client.listTaxpayers.mockResolvedValueOnce(page(registry.slice(0, 3), true, 'c1')).mockRejectedValueOnce(new ServiceUnavailableException('The State Tax System refused the taxpayer list: this server\'s IP address is not on the allow-list.'));
    await svc.run('run-1');
    expect(written).toEqual({});
    expect(runs[runs.length - 1]).toMatchObject({ status: 'FAILED', error: expect.stringContaining('allow-list') });
  });

  it('waits and goes on when the tax system says to slow down', async () => {
    client.listTaxpayers
      .mockRejectedValueOnce(new ServiceUnavailableException('The State Tax System refused the taxpayer list: the State Tax System is limiting requests; try again in 7 seconds.'))
      .mockResolvedValueOnce(page(registry, false));
    await svc.run('run-1');
    expect(svc.sleep).toHaveBeenCalledWith(7000);
    expect(runs.some((r) => r.status === 'COMPLETE')).toBe(true);
  });

  it('stops, not loops, when the cursor does not move', async () => {
    client.listTaxpayers.mockResolvedValue(page(registry.slice(0, 2), true, 'same'));
    await svc.run('run-1');
    expect(runs[runs.length - 1]).toMatchObject({ status: 'FAILED', error: expect.stringContaining('no new cursor') });
    expect(written).toEqual({});
  });

  it('stops when the sign-in cannot read the registry at all', async () => {
    client.getSyncManifest.mockResolvedValueOnce({ asOf: 'A' });
    await svc.run('run-1');
    expect(client.listTaxpayers).not.toHaveBeenCalled();
    expect(runs[runs.length - 1]).toMatchObject({ status: 'FAILED', error: expect.stringContaining('taxpayers.read') });
  });

  it('will not start without the tax system connected, or while another run is going', async () => {
    client.assertConfigured.mockImplementationOnce(() => { throw new ServiceUnavailableException('not connected'); });
    await expect(svc.start('s1')).rejects.toBeInstanceOf(ServiceUnavailableException);
    existingRunning = true;
    await expect(svc.start('s1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('learns the LGA codes and names from the registry, and keeps them only after a full read', async () => {
    const withLga = registry.map((r, i) => ({ ...r, lgaCode: i % 2 ? '44' : '21', lgaName: i % 2 ? 'Nasarawa' : 'Fagge' }));
    client.listTaxpayers.mockResolvedValueOnce(page(withLga, false));
    await svc.run('run-1');
    expect(lgas).toEqual({ '21': 'Fagge', '44': 'Nasarawa' });
    lgas = {};
    client.listTaxpayers.mockResolvedValueOnce(page(withLga.slice(0, 3), false));         // a short read
    await svc.run('run-2');
    expect(lgas).toEqual({});
  });

  it('lists the LGAs it has learned', async () => {
    expect(await svc.listLgas()).toEqual([{ code: '21', name: 'Fagge' }]);
  });
});
