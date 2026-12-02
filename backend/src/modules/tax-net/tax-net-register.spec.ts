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
    businessName: null, phone: '08031234567', email: null, address: '12 Zoo Road', lgaCode: 21, stateOfResidence: 'Kano',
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
    fetchMock.mockResolvedValueOnce(reply(200, { matched: true, tin: '01234567-0001', taxpayerId: 'TP-1', status: 'ACTIVE' }));
    const r = await svc.register('tp1', 's1');
    expect(r.outcome).toBe('LINKED'); expect(r.tin).toBe('01234567-0001');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0].data.tinIndex).toBe('idx:01234567-0001');
  });

  it('asks the tax system to register when it is not there, and stores no TIN: an officer must approve first', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { matched: false }))
      .mockResolvedValueOnce(reply(202, { result: 'PENDING_APPROVAL', registration: { registrationId: '3fa85f64-5717-4562-b3fc-2c963f66afa6', type: 'INDIVIDUAL', status: 'PENDING_APPROVAL', sourceSystem: 'FINDATA', sourceReference: 'tp1' } }));
    const r = await svc.register('tp1', 's1');
    expect(r.outcome).toBe('PENDING_APPROVAL'); expect(r.tin).toBeNull();
    expect(update).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toContain('/taxpayers/registrations');
    const sent = JSON.parse(init.body);
    expect(sent).toMatchObject({ type: 'INDIVIDUAL', sourceSystem: 'FINDATA', sourceReference: 'tp1', nin: '12345678901', dateOfBirth: '1988-04-02', state: 'Kano' });
    expect(sent.taxType).toBeUndefined(); expect(sent.registrationType).toBeUndefined();
    expect(init.headers['Idempotency-Key']).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(audit.log).toHaveBeenCalled();
  });

  it('links the existing TIN when the tax system answers ALREADY_REGISTERED', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { matched: false }))
      .mockResolvedValueOnce(reply(200, { result: 'ALREADY_REGISTERED', code: 'DUPLICATE_TAXPAYER', registration: { registrationId: 'r', status: 'REGISTERED', tin: '09999999-0001', taxpayerId: 'TP-2' } }));
    const r = await svc.register('tp1', 's1');
    expect(r.outcome).toBe('LINKED'); expect(r.tin).toBe('09999999-0001');
    expect(update.mock.calls[0][0].data.tinIndex).toBe('idx:09999999-0001');
  });

  it('writes nothing when the same request is already waiting for approval', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { matched: false }))
      .mockResolvedValueOnce(reply(200, { result: 'ALREADY_REQUESTED', existingRegistrationId: 'r', registration: { registrationId: '3fa85f64-5717-4562-b3fc-2c963f66afa6', type: 'INDIVIDUAL', status: 'PENDING_APPROVAL', sourceSystem: 'FINDATA', sourceReference: 'tp1' } }));
    const r = await svc.register('tp1', 's1');
    expect(r.outcome).toBe('PENDING_APPROVAL'); expect(update).not.toHaveBeenCalled();
  });

  it('names the fields the tax system rejects (422)', async () => {
    fetchMock
      .mockResolvedValueOnce(reply(200, { matched: false }))
      .mockResolvedValueOnce(reply(422, { error: { code: 'VALIDATION_FAILED', message: 'Body not valid', details: { lgaCode: {}, gender: {} }, requestId: 'r-7' } }));
    await expect(svc.register('tp1', 's1')).rejects.toThrow(/Fields: lgaCode, gender/);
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
    fetchMock.mockResolvedValueOnce(reply(200, { matched: false }));
    await expect(svc.register('tp1', 's1')).rejects.toBeInstanceOf(BadRequestException);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('a TIN already held by another FINDATA record is refused (duplicate), not silently shared', async () => {
    fetchMock.mockResolvedValueOnce(reply(200, { matched: true, tin: '01234567-0001' }));
    findFirst.mockResolvedValueOnce({ id: 'other' });
    await expect(svc.register('tp1', 's1')).rejects.toBeInstanceOf(BadRequestException);
    expect(update).not.toHaveBeenCalled();
  });

  it('a TIN typed by staff from the tax system still links (no tax-system call needed)', async () => {
    const r = await svc.register('tp1', 's1', { tin: '01234567-0009' });
    expect(r.outcome).toBe('MANUAL_LINK'); expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('the Register form', () => {
    it('previews what is missing: without an LGA code the tax system will not take the request', async () => {
      taxp = { ...baseTp, lgaCode: undefined, phone: null, address: null, dateOfBirth: null };
      const p = await svc.registerPreview('tp1');
      expect(p).toMatchObject({ kind: 'PIT_INDIVIDUAL', alreadyHasTin: false, hasNin: true, configured: true });
      expect(p.missing).toEqual(expect.arrayContaining(['dateOfBirth', 'phone', 'address', 'lgaCode']));
      expect(p.missing).not.toContain('nin');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a limited company previews as a PAYE request, and needs its LGA and employee count', async () => {
      taxp = { ...baseTp, type: 'CORPORATE', ninEnc: null, cacRcNumber: 'RC1', businessName: 'X Ltd', isLimitedLiability: true, address: '4 Way' };
      const p = await svc.registerPreview('tp1');
      expect(p.kind).toBe('PAYE');
      expect(p.missing).toEqual(['lgaCode', 'estimatedEmployees']);
    });

    it('registering with the details staff typed sends them, and still waits for the officer', async () => {
      taxp = { ...baseTp, lgaCode: undefined, phone: null };
      fetchMock
        .mockResolvedValueOnce(reply(200, { matched: false }))
        .mockResolvedValueOnce(reply(202, { result: 'PENDING_APPROVAL', registration: { registrationId: '3fa85f64-5717-4562-b3fc-2c963f66afa6', status: 'PENDING_APPROVAL' } }));
      const r = await svc.register('tp1', 's1', { extra: { lgaCode: '21', phone: '08031234567', gender: 'f' } });
      expect(r.outcome).toBe('PENDING_APPROVAL');
      const sent = JSON.parse(fetchMock.mock.calls[1][1].body);
      expect(sent).toMatchObject({ lgaCode: 21, phone: '08031234567', gender: 'F', nin: '12345678901' });
      expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ afterJson: expect.objectContaining({ registrationId: '3fa85f64-5717-4562-b3fc-2c963f66afa6' }) }));
    });

    it('bad details are refused before the tax system is asked anything', async () => {
      await expect(svc.register('tp1', 's1', { extra: { lgaCode: 'abc' } })).rejects.toBeInstanceOf(BadRequestException);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
