import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { TaxNetService } from './tax-net.service';
import { TaxAppClient } from '../tax-app/tax-app.client';
import { allowEveryKnownEndpoint, forgetSpecifiedEndpoints } from '../tax-app/tax-app.test-helper';

/**
 * FINDATA must never invent a TIN. Registration goes through the State Tax
 * System: link if it is there, register through it if it is not, and write
 * nothing if the tax system cannot be reached.
 */
describe('TaxNetService.register — relies on the State Tax System', () => {
  const baseTp = {
    id: 'tp1', type: 'INDIVIDUAL', tinIndex: null, ninEnc: 'enc:12345678901', cacRcNumber: null,
    firstName: 'Amina', middleName: null, lastName: 'Yusuf', dateOfBirth: new Date('1988-04-02'),
    businessName: null, phone: null, email: null, address: null, stateOfResidence: 'Kano',
    sector: null, businessType: null, isLimitedLiability: false,
  };
  let update: jest.Mock; let audit: { log: jest.Mock }; let taxp: any; let svc: TaxNetService; let client: TaxAppClient;
  let findFirst: jest.Mock; let fetchMock: jest.Mock;

  afterAll(() => forgetSpecifiedEndpoints());
  beforeEach(() => {
    allowEveryKnownEndpoint();
    process.env.TAX_APP_BASE_URL = 'https://tax.example/api/partner/v1';
    process.env.TAX_APP_API_KEY = 'k';
    taxp = { ...baseTp };
    update = jest.fn(async ({ data }: any) => ({ id: 'tp1', ...data }));
    findFirst = jest.fn(async () => null);
    audit = { log: jest.fn() };
    const prisma: any = { taxpayer: { findUnique: jest.fn(async () => taxp), update, findFirst } };
    const crypto: any = {
      decrypt: (s: string) => s.replace('enc:', ''), encrypt: (s: string) => `enc:${s}`, blindIndex: (s: string) => `idx:${s}`,
    };
    client = new TaxAppClient();
    svc = new TaxNetService(prisma, audit as any, crypto, {} as any, client);
    fetchMock = jest.fn(); (global as any).fetch = fetchMock;
  });
  const reply = (status: number, body: any) => ({ status, ok: status < 300, json: async () => body });

  it('links the real TIN when the tax system already has the taxpayer (no registration call)', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { data: { id: 'TP-1', tin: '01234567-0001', status: 'ACTIVE', deleted: false, updatedAt: '2026-01-02T03:04:05.000000Z' } }));
    const r = await svc.register('tp1', 's1');
    expect(r.outcome).toBe('LINKED'); expect(r.tin).toBe('01234567-0001');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].data.tinIndex).toBe('idx:01234567-0001');
  });

  it('registers through the tax system when it is not there, and stores the TIN it issues', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } }))
      .mockResolvedValueOnce(reply(201, { tin: '09999999-0001', taxpayerId: 'TP-2', status: 'REGISTERED', registeredAt: '2026-11-16' }));
    const r = await svc.register('tp1', 's1');
    expect(r.outcome).toBe('REGISTERED'); expect(r.tin).toBe('09999999-0001');
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toContain('/taxpayers/registrations');
    const sent = JSON.parse(init.body);
    expect(sent).toMatchObject({ registrationType: 'INDIVIDUAL', taxType: 'PIT', sourceSystem: 'FINDATA', nin: '12345678901', dateOfBirth: '1988-04-02' });
    expect(init.headers['Idempotency-Key']).toBeTruthy();
  });

  it('writes nothing when the tax system holds the request for officer approval', async () => {
    fetchMock.mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } })).mockResolvedValueOnce(reply(202, { status: 'PENDING_APPROVAL', taxpayerId: 'TP-3' }));
    const r = await svc.register('tp1', 's1');
    expect(r.outcome).toBe('PENDING_APPROVAL'); expect(r.tin).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  it('a failed lookup is NOT treated as "not registered": no registration, no write', async () => {
    fetchMock.mockResolvedValueOnce(reply(500, {}));
    await expect(svc.register('tp1', 's1')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses (503) and makes no call when the tax system link is not configured — no made-up TIN', async () => {
    delete process.env.TAX_APP_BASE_URL;
    await expect(svc.register('tp1', 's1')).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled(); expect(update).not.toHaveBeenCalled();
  });

  it('will not look up or register a taxpayer with no NIN or RC number', async () => {
    taxp = { ...baseTp, ninEnc: null };
    await expect(svc.register('tp1', 's1')).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a limited company missing from the tax system is sent to PAYE registration, not income-tax registration', async () => {
    taxp = { ...baseTp, type: 'CORPORATE', ninEnc: null, cacRcNumber: 'RC123456', isLimitedLiability: true };
    fetchMock.mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } }));
    await expect(svc.register('tp1', 's1')).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a TIN already held by another FINDATA record is refused (duplicate), not silently shared', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { data: { id: 'TP-9', tin: '01234567-0001', deleted: false, updatedAt: '2026-01-02T03:04:05.000000Z' } }));
    findFirst.mockResolvedValueOnce({ id: 'other' });
    await expect(svc.register('tp1', 's1')).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it('a TIN typed by staff from the tax system still links (no tax-system call needed)', async () => {
    const r = await svc.register('tp1', 's1', { tin: '01234567-0009' });
    expect(r.outcome).toBe('MANUAL_LINK'); expect(fetchMock).not.toHaveBeenCalled();
  });
});
