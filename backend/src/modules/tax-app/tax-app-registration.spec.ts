import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { TaxAppClient, idempotencyKeyFor, missingPayeFields, missingTaxpayerFields, type TaxAppRegisterTaxpayerInput } from './tax-app.client';

/**
 * Registration, as the State Tax System specifies it: every request waits for a KIRS officer's approval (no TIN until they
 * decide), required fields are enforced here before anything is sent, a single call carries an Idempotency-Key header and
 * a bulk item carries idempotencyKey, and the decision is read back from /registrations.
 */
describe('TaxAppClient — registration, decisions, manifest and health (published)', () => {
  const published = TaxAppClient.specifiedEndpoints;
  let fetchMock: jest.Mock;
  let client: TaxAppClient;
  const UUID = '3fa85f64-5717-4562-b3fc-2c963f66afa6';
  const reply = (status: number, body: any, headers: Record<string, string> = {}) => ({
    status, ok: status < 300, json: async () => body, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  });
  const token = (scope = 'registrations.write') => reply(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600, scope });
  const reg = (extra: any = {}) => ({ registrationId: UUID, type: 'INDIVIDUAL', status: 'PENDING_APPROVAL', sourceSystem: 'FINDATA', sourceReference: 'c1', ...extra });
  const apiCalls = () => fetchMock.mock.calls.filter((c) => !String(c[0]).endsWith('/oauth/token'));

  const person: TaxAppRegisterTaxpayerInput = {
    registrationType: 'INDIVIDUAL', firstName: 'Amina', middleName: 'Bello', lastName: 'Yusuf', dateOfBirth: '1988-04-12',
    nin: '12345678901', phone: '08031234567', email: 'amina@example.com', address: '12 Zoo Road', lgaCode: 21, gender: 'F',
    stateOfResidence: 'Kano State', sector: 'Trade', occupation: 'Trader', sourceCaseId: 'c1',
  };
  const business: TaxAppRegisterTaxpayerInput = {
    registrationType: 'BUSINESS_NAME', businessName: 'Yusuf Stores', legalForm: 'SOLE_PROPRIETOR', rcNumber: 'BN9988776', businessType: 'Retail',
    proprietors: [{ firstName: 'Amina', lastName: 'Yusuf', nin: '12345678901' }], phone: '08031234567', address: '12 Zoo Road', lgaCode: 21, sourceCaseId: 'b1',
  };

  beforeEach(() => {
    process.env.TAX_APP_BASE_URL = 'https://tax.example/api/partner/v1';
    process.env.TAX_APP_CLIENT_ID = 'findata'; process.env.TAX_APP_CLIENT_SECRET = 's3cret';
    client = new TaxAppClient();
    fetchMock = jest.fn(); (global as any).fetch = fetchMock;
  });
  afterEach(() => {
    TaxAppClient.specifiedEndpoints = published;
    delete process.env.TAX_APP_BASE_URL; delete process.env.TAX_APP_CLIENT_ID; delete process.env.TAX_APP_CLIENT_SECRET;
  });

  describe('what is required', () => {
    it('an individual needs name, date of birth, NIN, phone, address and the Kano LGA code', () => {
      expect(missingTaxpayerFields(person)).toEqual([]);
      expect(missingTaxpayerFields({ registrationType: 'INDIVIDUAL', sourceCaseId: 'x' }))
        .toEqual(['firstName', 'lastName', 'dateOfBirth', 'nin', 'phone', 'address', 'lgaCode']);
    });
    it('a business name needs its name, legal form, nature of business, proprietors, phone, address and LGA code', () => {
      expect(missingTaxpayerFields(business)).toEqual([]);
      expect(missingTaxpayerFields({ registrationType: 'BUSINESS_NAME', sourceCaseId: 'x' }))
        .toEqual(['businessName', 'legalForm', 'natureOfBusiness', 'proprietors', 'phone', 'address', 'lgaCode']);
    });
    it('a company PAYE registration needs name, RC number, address, LGA code and the estimated employees', () => {
      const ok = { businessName: 'X Ltd', rcNumber: 'RC1', tin: null, address: '4 Way', lgaCode: 21, estimatedEmployees: 40, sourceCaseId: 'c' };
      expect(missingPayeFields(ok)).toEqual([]);
      expect(missingPayeFields({ businessName: 'X Ltd', rcNumber: 'RC1', tin: null, sourceCaseId: 'c' })).toEqual(['address', 'lgaCode', 'estimatedEmployees']);
    });
    it('the LGA code must be a whole number', () => {
      expect(missingTaxpayerFields({ ...person, lgaCode: 21.5 })).toEqual(['lgaCode (a whole number)']);
    });
    it('an incomplete request is refused before anything is sent, naming what is missing', async () => {
      await expect(client.registerTaxpayer({ ...person, lgaCode: null, phone: '' })).rejects.toThrow(/requires phone, lgaCode/);
      await expect(client.registerTaxpayer({ ...person, lgaCode: null })).rejects.toBeInstanceOf(BadRequestException);
      await expect(client.registerPaye({ businessName: 'X Ltd', rcNumber: 'RC1', tin: null, sourceCaseId: 'c' })).rejects.toThrow(/requires address, lgaCode, estimatedEmployees/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('one registration', () => {
    it('sends the documented individual body, with an Idempotency-Key header, and gets a request awaiting approval', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(202, { result: 'PENDING_APPROVAL', registration: reg() }));
      const r = await client.registerTaxpayer(person);
      expect(r).toEqual({ status: 'PENDING_APPROVAL', registrationId: UUID, taxpayerId: undefined });
      expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('scope')).toBe('registrations.write');
      const [url, init] = apiCalls()[0];
      expect(String(url)).toBe('https://tax.example/api/partner/v1/taxpayers/registrations');
      expect(init.headers['Idempotency-Key']).toBe(idempotencyKeyFor('pit', 'c1'));
      expect(JSON.parse(init.body)).toEqual({
        type: 'INDIVIDUAL', sourceSystem: 'FINDATA', sourceReference: 'c1', firstName: 'Amina', middleName: 'Bello', lastName: 'Yusuf',
        dateOfBirth: '1988-04-12', gender: 'F', nin: '12345678901', occupation: 'Trader', phone: '08031234567', email: 'amina@example.com',
        address: '12 Zoo Road', lgaCode: 21, state: 'Kano State', sector: 'Trade',
      });
    });

    it('sends the documented business-name body', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(202, { result: 'PENDING_APPROVAL', registration: reg({ type: 'BUSINESS_NAME' }) }));
      await client.registerTaxpayer(business);
      expect(JSON.parse(apiCalls()[0][1].body)).toEqual({
        type: 'BUSINESS_NAME', sourceSystem: 'FINDATA', sourceReference: 'b1', businessName: 'Yusuf Stores', legalForm: 'SOLE_PROPRIETOR',
        cacNumber: 'BN9988776', natureOfBusiness: 'Retail', proprietors: [{ firstName: 'Amina', lastName: 'Yusuf', nin: '12345678901' }],
        phone: '08031234567', address: '12 Zoo Road', lgaCode: 21,
      });
    });

    it('the same case always gets the same key, so a retry is a replay and not a second registration', () => {
      expect(idempotencyKeyFor('pit', 'c1')).toBe(idempotencyKeyFor('pit', 'c1'));
      expect(idempotencyKeyFor('pit', 'c1')).not.toBe(idempotencyKeyFor('pit', 'c2'));
      expect(idempotencyKeyFor('pit', 'c1')).not.toBe(idempotencyKeyFor('paye', 'c1'));
      expect(idempotencyKeyFor('pit', 'c1')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    it('ALREADY_REGISTERED links the existing TIN; ALREADY_REQUESTED is still pending', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { result: 'ALREADY_REGISTERED', code: 'DUPLICATE_TAXPAYER', existingRegistrationId: UUID, registration: reg({ status: 'REGISTERED', tin: '2403100000002', taxpayerId: '4' }) }));
      expect(await client.registerTaxpayer(person)).toEqual({ status: 'REGISTERED', alreadyRegistered: true, tin: '2403100000002', taxpayerId: '4', registrationId: UUID });
      fetchMock.mockResolvedValueOnce(reply(200, { result: 'ALREADY_REQUESTED', existingRegistrationId: UUID, registration: reg() }));
      expect(await client.registerTaxpayer(person)).toMatchObject({ status: 'PENDING_APPROVAL', registrationId: UUID });
      fetchMock.mockResolvedValueOnce(reply(200, { result: 'ALREADY_REGISTERED', registration: reg({ status: 'REGISTERED' }) }));   // no TIN given
      await expect(client.registerTaxpayer(person)).rejects.toThrow(/gave no TIN/);
    });

    it('names the fields a 422 lists, and refuses anything that is not a readable answer', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(422, { error: { code: 'VALIDATION_FAILED', message: 'Body not valid', details: { lgaCode: {}, nin: {} }, requestId: 'r-1' } }));
      await expect(client.registerTaxpayer(person)).rejects.toThrow(/Fields: lgaCode, nin.*r-1/);
      fetchMock.mockResolvedValueOnce(reply(202, { result: 'WHO_KNOWS' }));
      await expect(client.registerTaxpayer(person)).rejects.toThrow(/unreadable registration answer/);
    });

    it('PAYE: sends the documented body; a new request waits, and an existing company comes back with its TIN as the number', async () => {
      const paye = { businessName: 'New Widgets Ltd', rcNumber: 'RC1987654', tin: null, address: '4 Murtala Mohammed Way', lgaCode: 21, estimatedEmployees: 40, sourceCaseId: 'k1' };
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(202, { result: 'PENDING_APPROVAL', registration: reg({ type: 'COMPANY_PAYE' }) }));
      expect(await client.registerPaye(paye)).toEqual({ status: 'PENDING_APPROVAL', registrationId: UUID });
      const [url, init] = apiCalls()[0];
      expect(String(url)).toBe('https://tax.example/api/partner/v1/paye/registrations');
      expect(init.headers['Idempotency-Key']).toBe(idempotencyKeyFor('paye', 'k1'));
      expect(JSON.parse(init.body)).toEqual({ sourceSystem: 'FINDATA', sourceReference: 'k1', businessName: 'New Widgets Ltd', rcNumber: 'RC1987654', address: '4 Murtala Mohammed Way', lgaCode: 21, estimatedEmployees: 40 });
      fetchMock.mockResolvedValueOnce(reply(200, { result: 'ALREADY_REGISTERED', registration: reg({ status: 'REGISTERED', tin: '2403100000055', payeNumber: '2403100000055', employerId: 'EMP-1' }) }));
      expect(await client.registerPaye(paye)).toMatchObject({ status: 'REGISTERED', payeRegNumber: '2403100000055', employerId: 'EMP-1' });
    });
  });

  describe('bulk registration', () => {
    it('sends each item with its idempotencyKey, leaves out an incomplete one and reports it', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { data: [
        { sourceReference: 'c1', idempotencyKey: idempotencyKeyFor('pit', 'c1'), httpStatus: 202, result: 'PENDING_APPROVAL', registration: reg() },
      ], meta: { count: 1 } }));
      const out = await client.registerTaxpayersBulk([person, { ...person, sourceCaseId: 'c2', lgaCode: null }]);
      const sent = JSON.parse(apiCalls()[0][1].body);
      expect(String(apiCalls()[0][0])).toBe('https://tax.example/api/partner/v1/taxpayers/registrations/bulk');
      expect(sent.items).toHaveLength(1);
      expect(sent.items[0]).toMatchObject({ sourceReference: 'c1', idempotencyKey: idempotencyKeyFor('pit', 'c1'), type: 'INDIVIDUAL', lgaCode: 21 });
      expect(out.get('c1')).toMatchObject({ status: 'PENDING_APPROVAL', registrationId: UUID });
      expect(out.get('c2')).toMatchObject({ status: 'ERROR', error: expect.stringContaining('lgaCode') });
    });

    it('sends nothing at all when every item is incomplete', async () => {
      const out = await client.registerTaxpayersBulk([{ ...person, lgaCode: null }]);
      expect(out.get('c1')?.status).toBe('ERROR');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reads each item by its own httpStatus: one bad item never fails the batch, and an existing TIN is linked', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { data: [
        { sourceReference: 'c1', httpStatus: 202, result: 'PENDING_APPROVAL', registration: reg() },
        { sourceReference: 'c2', httpStatus: 422, error: { code: 'INVALID_ITEM', message: 'bad nin' } },
        { sourceReference: 'c3', httpStatus: 200, result: 'ALREADY_REGISTERED', registration: reg({ status: 'REGISTERED', tin: '2403100000003', taxpayerId: '9' }) },
        { sourceReference: 'c4', httpStatus: 200, result: 'ALREADY_REQUESTED', registration: reg() },
      ], meta: { count: 4 } }));
      const out = await client.registerTaxpayersBulk(['c1', 'c2', 'c3', 'c4'].map((id) => ({ ...person, sourceCaseId: id })));
      expect(out.get('c1')?.status).toBe('PENDING_APPROVAL');
      expect(out.get('c2')).toMatchObject({ status: 'ERROR', error: 'bad nin' });
      expect(out.get('c3')).toMatchObject({ status: 'ALREADY_REGISTERED', tin: '2403100000003' });
      expect(out.get('c4')?.status).toBe('PENDING_APPROVAL');
    });

    it('PAYE bulk: an existing company is registered with its TIN as the number, a new one waits', async () => {
      const paye = (id: string) => ({ businessName: 'X Ltd', rcNumber: 'RC1', tin: null, address: '4 Way', lgaCode: 21, estimatedEmployees: 5, sourceCaseId: id });
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { data: [
        { sourceReference: 'k1', httpStatus: 200, result: 'ALREADY_REGISTERED', registration: reg({ status: 'REGISTERED', tin: '2403100000055', payeNumber: '2403100000055' }) },
        { sourceReference: 'k2', httpStatus: 202, result: 'PENDING_APPROVAL', registration: reg() },
      ], meta: { count: 2 } }));
      const out = await client.registerPayeBulk([paye('k1'), paye('k2'), { ...paye('k3'), estimatedEmployees: null }]);
      expect(out.get('k1')).toMatchObject({ status: 'REGISTERED', ok: true, payeRegNumber: '2403100000055' });
      expect(out.get('k2')).toMatchObject({ status: 'PENDING_APPROVAL', ok: false });
      expect(out.get('k3')).toMatchObject({ status: 'ERROR', error: expect.stringContaining('estimatedEmployees') });
      expect(JSON.parse(apiCalls()[0][1].body).items.map((i: any) => i.sourceReference)).toEqual(['k1', 'k2']);
    });

    it('refuses a batch over 500 before sending', async () => {
      const many = Array.from({ length: 501 }, (_, i) => ({ ...person, sourceCaseId: `c${i}` }));
      await expect(client.registerTaxpayersBulk(many)).rejects.toThrow(/at most 500/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('the decision on a request', () => {
    it('reads one registration by its id', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { data: reg({ status: 'REGISTERED', tin: '2403100000009', decidedAt: '2026-12-03T08:00:00.000Z' }) }));
      const r = await client.getRegistration(UUID);
      expect(r).toMatchObject({ registrationId: UUID, status: 'REGISTERED', tin: '2403100000009' });
      expect(String(apiCalls()[0][0])).toBe(`https://tax.example/api/partner/v1/registrations/${UUID}`);
    });
    it('404 is "no such record"; an id that is not a UUID is refused before anything is sent', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } }));
      expect(await client.getRegistration(UUID)).toBeNull();
      fetchMock.mockReset();
      await expect(client.getRegistration('12345')).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it('lists our requests with only the documented filters, and follows the cursor', async () => {
      fetchMock.mockResolvedValueOnce(token())
        .mockResolvedValueOnce(reply(200, { data: [reg()], meta: { count: 1, nextCursor: 'cur==', hasMore: true } }))
        .mockResolvedValueOnce(reply(200, { data: [reg({ registrationId: 'b' })], meta: { count: 1, nextCursor: null, hasMore: false } }));
      const seen: string[] = [];
      for await (const p of client.eachRegistrationPage({ status: 'PENDING_APPROVAL', updatedSince: '2026-01-01T00:00:00Z', limit: 100 })) seen.push(...p.data.map((d) => d.registrationId));
      expect(seen).toEqual([UUID, 'b']);
      const u = new URL(String(apiCalls()[0][0]));
      expect(u.pathname).toBe('/api/partner/v1/registrations');
      expect(Object.fromEntries(u.searchParams)).toEqual({ status: 'PENDING_APPROVAL', updatedSince: '2026-01-01T00:00:00Z', limit: '100' });
      expect(new URL(String(apiCalls()[1][0])).searchParams.get('cursor')).toBe('cur==');
      await expect(client.listRegistrations({ status: 'DONE' as any })).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  describe('manifest and health', () => {
    it('reads the record counts, asking for the three read scopes and using whichever are held', async () => {
      const manifest = { asOf: '2026-12-02T09:14:48.031Z', taxpayers: { records: 10, deleted: 1, active: 9, latestUpdatedAt: '2026-12-02T09:00:00Z' } };
      fetchMock.mockResolvedValueOnce(token('taxpayers.read')).mockResolvedValueOnce(reply(200, manifest));
      expect(await client.getSyncManifest()).toEqual(manifest);
      expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('scope')).toBe('taxpayers.read returns.read payments.read');
      expect(String(apiCalls()[0][0])).toBe('https://tax.example/api/partner/v1/sync/manifest');
    });
    it('health needs no token and not even a client id', async () => {
      delete process.env.TAX_APP_CLIENT_ID; delete process.env.TAX_APP_CLIENT_SECRET;
      fetchMock.mockResolvedValueOnce(reply(200, { status: 'ok', environment: 'sandbox', version: 'v1', time: '2026-12-02T09:14:48.038Z' }));
      expect(await client.health()).toMatchObject({ status: 'ok', environment: 'sandbox' });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][1].headers.Authorization).toBeUndefined();
      expect(String(fetchMock.mock.calls[0][0])).toBe('https://tax.example/api/partner/v1/health');
    });
    it('health says so when the tax system\'s database is unreachable (503)', async () => {
      fetchMock.mockResolvedValueOnce(reply(503, {}));
      await expect(client.health()).rejects.toThrow(/database is unreachable/);
    });
  });
});
