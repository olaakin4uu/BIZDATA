import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Workbook } from 'exceljs';
import { TaxNetHandoverService } from './tax-net-handover.service';
import { TaxAppClient } from '../tax-app/tax-app.client';
import { allowEveryKnownEndpoint, forgetSpecifiedEndpoints } from '../tax-app/tax-app.test-helper';

/** Hand-over of the unregistered list: export gate, returned-number import, and the push to the tax system. */
describe('TaxNetHandoverService', () => {
  let svc: TaxNetHandoverService; let client: TaxAppClient;
  let store: Map<string, any>; let update: jest.Mock; let audit: { log: jest.Mock };
  let pii: { canRevealPii: jest.Mock }; let fetchMock: jest.Mock;

  const tp = (id: string, extra: any = {}) => ({
    id, type: 'INDIVIDUAL', tinIndex: null, tinEnc: null, ninEnc: `enc:NIN${id}`, cacRcNumber: null,
    firstName: 'A', middleName: null, lastName: id, dateOfBirth: new Date('1990-01-02'), businessName: null,
    phone: '08031234567', email: null, address: '12 Zoo Road', stateOfResidence: 'Kano', sector: null, businessType: 'Retail',
    lgaCode: 21, estimatedEmployees: 40, legalForm: 'SOLE_PROPRIETOR', proprietors: [{ firstName: 'A', lastName: 'B', nin: '12345678901' }],
    isLimitedLiability: false, payeStatus: 'UNKNOWN', ...extra,
  });

  afterAll(() => forgetSpecifiedEndpoints());
  beforeEach(() => {
    allowEveryKnownEndpoint();
    process.env.TAX_APP_BASE_URL = 'https://tax.example/api/partner/v1'; process.env.TAX_APP_API_KEY = 'k';
    store = new Map([['p1', tp('p1')], ['p2', tp('p2')], ['c1', tp('c1', { type: 'CORPORATE', cacRcNumber: 'RC1', isLimitedLiability: true, businessName: 'Acme Ltd', ninEnc: null })]]);
    update = jest.fn(async ({ where, data }: any) => ({ ...store.get(where.id), ...data }));
    audit = { log: jest.fn() };
    pii = { canRevealPii: jest.fn(async () => true) };
    const prisma: any = {
      taxpayer: {
        findMany: jest.fn(async ({ where }: any) => {
          if (where?.id?.in) return where.id.in.map((i: string) => store.get(i)).filter(Boolean);
          if (where?.tinIndex?.in) return [...store.values()].filter((t) => where.tinIndex.in.includes(t.tinIndex));
          return [];
        }),
        findFirst: jest.fn(async ({ where }: any) => [...store.values()].find((t) => t.tinIndex === where.tinIndex && t.id !== where.NOT?.id) ?? null),
        update,
      },
      tenant: { findFirst: jest.fn(async () => ({ shortName: 'KIRS' })) },
      $queryRawUnsafe: jest.fn(async () => []),
    };
    const crypto: any = { decrypt: (s: string) => s.replace('enc:', ''), encrypt: (s: string) => `enc:${s}`, blindIndex: (s: string) => `idx:${s}` };
    const reportable: any = { reportableTaxpayerIds: async () => new Set(['p1', 'p2', 'c1']) };
    client = new TaxAppClient();
    svc = new TaxNetHandoverService(prisma, audit as any, crypto, reportable, pii as any, client);
    jest.spyOn(svc as any, 'idsFor').mockImplementation(async (where: any) => (String(where).includes('INDIVIDUAL') ? ['p1', 'p2'] : ['c1']));
    fetchMock = jest.fn(); (global as any).fetch = fetchMock;
  });
  const reply = (status: number, body: any) => ({ status, ok: status < 300, json: async () => body });

  // ── export ────────────────────────────────────────────────────────────────
  it('refuses the export (it holds NINs) to a role that may not see PII', async () => {
    pii.canRevealPii.mockResolvedValueOnce(false);
    await expect(svc.export({ id: 's1' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('exports a watermarked workbook with the PIT and PAYE sheets, a ref column, and no money figures', async () => {
    const r = await svc.export({ id: 's1', firstName: 'Ola' });
    expect(r.pit).toBe(2); expect(r.paye).toBe(1);
    const wb = new Workbook(); await wb.xlsx.load(r.buffer as any);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Read me', 'PIT', 'PAYE']);
    const pit = wb.getWorksheet('PIT')!;
    const head = pit.getRow(3).values as any[];
    expect(head).toContain('FINDATA ref'); expect(head).toContain('NIN'); expect(head).toContain('TIN (tax system fills in)');
    expect(head.join('|').toLowerCase()).not.toMatch(/inflow|amount|income/);
    expect(pit.getRow(4).getCell(1).text).toBe('p1'); expect(pit.getRow(4).getCell(8).text).toBe('NINp1');
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'EXPORT_UNREGISTERED_TAXNET' }));
  });

  // ── import of the returned file ───────────────────────────────────────────
  async function returnedFile(rows: (string | null)[][], paye?: (string | null)[][]) {
    const wb = new Workbook();
    const ws = wb.addWorksheet('PIT'); ws.addRow(['banner']); ws.addRow(['title']);
    ws.addRow(['FINDATA ref', 'Type', 'TIN (tax system fills in)']); rows.forEach((r) => ws.addRow(r));
    if (paye) { const w2 = wb.addWorksheet('PAYE'); w2.addRow(['x']); w2.addRow(['y']); w2.addRow(['FINDATA ref', 'TIN (if known)', 'PAYE number (tax system fills in)', 'TIN (tax system fills in)']); paye.forEach((r) => w2.addRow(r)); }
    return { originalname: 'back.xlsx', buffer: (await wb.xlsx.writeBuffer()) as unknown as Buffer };
  }

  it('stores the TINs the tax system returned, matched by FINDATA ref; blank rows are skipped', async () => {
    const f = await returnedFile([['p1', 'INDIVIDUAL', '01234567-0001'], ['p2', 'INDIVIDUAL', null]]);
    const r = await svc.importReturned('s1', f);
    expect(r).toMatchObject({ tinsLinked: 1, skipped: 1, failed: 0 });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].data.tinIndex).toBe('idx:01234567-0001');
  });

  it('a dry run writes nothing', async () => {
    const r = await svc.importReturned('s1', await returnedFile([['p1', 'I', '01234567-0001']]), { dryRun: true });
    expect(r.tinsLinked).toBe(1); expect(update).not.toHaveBeenCalled();
  });

  it('rejects an unknown ref, a bad-looking TIN, a repeated TIN and a TIN already held elsewhere', async () => {
    store.set('p3', tp('p3', { tinIndex: 'idx:99999999-0001' }));
    const f = await returnedFile([['nope', 'I', '01234567-0001'], ['p1', 'I', '??'], ['p1', 'I', '11111111-0001'], ['p2', 'I', '11111111-0001'], ['p2', 'I', '99999999-0001']]);
    const r = await svc.importReturned('s1', f);
    expect(r.tinsLinked).toBe(1);               // only the first p1 row with 11111111-0001
    expect(r.failed).toBe(4);
    expect(r.errors.join('\n')).toMatch(/no taxpayer|does not look like|already held/);
  });

  it('stores a PAYE number for a company, and refuses one for an individual', async () => {
    const f = await returnedFile([], [['c1', null, 'PAYE-KN-0099', null], ['p1', null, 'PAYE-KN-0100', null]]);
    const r = await svc.importReturned('s1', f);
    expect(r.payeSet).toBe(1); expect(r.failed).toBe(1);
    const data = update.mock.calls[0][0].data;
    expect(data).toMatchObject({ payeStatus: 'REGISTERED', payeRegNumber: 'PAYE-KN-0099', payeSource: 'TAX_APP_SYNC' });
  });

  it('refuses a file that is not the FINDATA export', async () => {
    const wb = new Workbook(); wb.addWorksheet('x').addRow(['a', 'b']);
    await expect(svc.importReturned('s1', { originalname: 'x.xlsx', buffer: (await wb.xlsx.writeBuffer()) as any })).rejects.toBeInstanceOf(BadRequestException);
  });

  // ── push ──────────────────────────────────────────────────────────────────
  it('push: links those already registered and registers only those the tax system does not have', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { data: [{ ref: 'p1', matched: true, tin: '01234567-0001' }, { ref: 'p2', matched: false }], meta: { count: 2 } }))
      .mockResolvedValueOnce(reply(200, { data: [{ sourceReference: 'p2', httpStatus: 202, result: 'PENDING_APPROVAL', registration: { registrationId: '3fa85f64-5717-4562-b3fc-2c963f66afa6', status: 'PENDING_APPROVAL' } }], meta: { count: 1 } }));
    const r = await svc.push('s1', { kind: 'pit' });
    // a new request is never answered with a TIN: an officer has to approve it first, so it is pending, not registered
    expect(r.pit).toMatchObject({ candidates: 2, linked: 1, registered: 0, pending: 1, failed: 0 });
    const regBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(fetchMock.mock.calls[1][0]).toContain('/taxpayers/registrations/bulk');
    expect(regBody.items).toHaveLength(1);
    expect(regBody.items[0]).toMatchObject({ sourceReference: 'p2', nin: 'NINp2', type: 'INDIVIDUAL', sourceSystem: 'FINDATA' });
    expect(regBody.items[0].idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(regBody.items[0].taxType).toBeUndefined();
  });

  it('push: a person with no answer from the lookup is NOT registered', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { data: [{ ref: 'p1', matched: true, tin: '01234567-0001' }, { ref: 'p2', error: { code: 'INVALID_ITEM', message: 'bad' } }], meta: { count: 2 } })); // p2 unanswered (error entry)
    const r = await svc.push('s1', { kind: 'pit' });
    expect(r.pit).toMatchObject({ linked: 1, registered: 0, failed: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('push: held-for-approval and refused rows write nothing; the rest still land', async () => {
    store.set('p4', tp('p4'));
    (svc as any).idsFor.mockImplementation(async (w: any) => (String(w).includes('INDIVIDUAL') ? ['p1', 'p2', 'p4'] : []));
    fetchMock
      .mockResolvedValueOnce(reply(200, { data: ['p1', 'p2', 'p4'].map((ref) => ({ ref, matched: false })), meta: { count: 3 } }))
      .mockResolvedValueOnce(reply(200, { data: [
        { sourceReference: 'p1', httpStatus: 202, result: 'PENDING_APPROVAL', registration: { registrationId: '3fa85f64-5717-4562-b3fc-2c963f66afa6', status: 'PENDING_APPROVAL' } },
        { sourceReference: 'p2', httpStatus: 422, error: { code: 'INVALID_ITEM', message: 'bad NIN' } },
        { sourceReference: 'p4', httpStatus: 200, result: 'ALREADY_REGISTERED', registration: { registrationId: '3fa85f64-5717-4562-b3fc-2c963f66afa6', status: 'REGISTERED', tin: '05555555-0001' } }], meta: { count: 3 } }));
    const r = await svc.push('s1', { kind: 'pit' });
    expect(r.pit).toMatchObject({ pending: 1, failed: 1, linked: 1, registered: 0 });
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('push: stops, applies nothing more and reports the reason when the tax system fails mid-way', async () => {
    fetchMock.mockResolvedValueOnce(reply(500, {}));
    const r = await svc.push('s1', { kind: 'all' });
    expect(r.firstError).toMatch(/refused the batch/);
    expect(r.paye.candidates).toBe(0);            // PAYE not attempted after the failure
    expect(update).not.toHaveBeenCalled();
  });

  it('push: registers companies for PAYE and stores the number the tax system returns', async () => {
    // a company already registered: its "PAYE number" is its TIN (eeziTax has no separate PAYE number)
    fetchMock.mockResolvedValueOnce(reply(200, { data: [{ sourceReference: 'c1', httpStatus: 200, result: 'ALREADY_REGISTERED', registration: { registrationId: '3fa85f64-5717-4562-b3fc-2c963f66afa6', status: 'REGISTERED', tin: '2403100000055', payeNumber: '2403100000055', employerId: 'EMP-1' } }], meta: { count: 1 } }));
    const r = await svc.push('s1', { kind: 'paye' });
    expect(r.paye).toMatchObject({ registered: 1, failed: 0 });
    expect(update.mock.calls[0][0].data).toMatchObject({ payeStatus: 'REGISTERED', payeRegNumber: '2403100000055' });
  });

  it('push: a new company PAYE request waits for an officer: nothing is recorded as registered', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { data: [{ sourceReference: 'c1', httpStatus: 202, result: 'PENDING_APPROVAL', registration: { registrationId: '3fa85f64-5717-4562-b3fc-2c963f66afa6', status: 'PENDING_APPROVAL' } }], meta: { count: 1 } }));
    const r = await svc.push('s1', { kind: 'paye' });
    expect(r.paye).toMatchObject({ registered: 0, pending: 1, failed: 0 });
    expect(update).not.toHaveBeenCalled();
  });

  it('push: refuses with no call when the tax system link is not configured', async () => {
    delete process.env.TAX_APP_API_KEY;
    await expect(svc.push('s1', {})).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
