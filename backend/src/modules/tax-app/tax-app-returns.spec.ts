import { ServiceUnavailableException } from '@nestjs/common';
import { TaxAppClient } from './tax-app.client';

/** GET /returns: documented filters only, money passed on as text, cursor followed as given, their error terms. */
describe('TaxAppClient — GET /returns (published)', () => {
  const published = TaxAppClient.specifiedEndpoints;
  let fetchMock: jest.Mock;
  let client: TaxAppClient;
  const reply = (status: number, body: any, headers: Record<string, string> = {}) => ({
    status, ok: status < 300, json: async () => body, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  });
  const token = () => reply(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600, scope: 'returns.read' });
  const ret = (id: string, extra: any = {}) => ({
    id, taxpayerId: 'TP-1', tin: '2403100000002', year: 2025, period: '2025', taxType: 'PIT', grossIncome: '3200000.00',
    assessableIncome: '3200000.00', chargeableIncome: '2355500.00', taxAssessed: '382655.00', currency: 'NGN',
    assessmentType: 'SELF_ASSESSMENT', status: 'FILED', deleted: false, updatedAt: '2026-12-02T09:07:43.402Z', ...extra,
  });
  const page = (items: any[], hasMore: boolean, nextCursor: string | null = null) =>
    reply(200, { data: items, meta: { count: items.length, nextCursor, hasMore, asOf: '2026-12-02T09:07:43.402Z' } });
  const apiCalls = () => fetchMock.mock.calls.filter((c) => !String(c[0]).endsWith('/oauth/token'));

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

  it('is on the published list and needs the returns.read permission', () => {
    expect(TaxAppClient.specifiedEndpoints).toContainEqual({ method: 'GET', path: '/returns', scope: 'returns.read' });
  });

  it('signs in for returns.read and sends only the filters it was given', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(page([ret('r1')], false));
    const r = await client.listReturns({ updatedSince: '2026-01-01T00:00:00Z', year: 2025, taxType: 'PIT', tin: '2403100000002', limit: 100 });
    expect(r.data[0].id).toBe('r1');
    expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('scope')).toBe('returns.read');
    const u = new URL(String(apiCalls()[0][0]));
    expect(u.pathname).toBe('/api/partner/v1/returns');
    expect(Object.fromEntries(u.searchParams)).toEqual({ updatedSince: '2026-01-01T00:00:00Z', year: '2025', taxType: 'PIT', tin: '2403100000002', limit: '100' });
  });

  it('passes money on exactly as the text it arrives in, never as a number', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(page([ret('r1', { assessableIncome: '16200000.00', taxAssessed: '0.10' })], false));
    const r = await client.listReturns();
    expect(r.data[0].assessableIncome).toBe('16200000.00');
    expect(typeof r.data[0].taxAssessed).toBe('string');
    expect(r.data[0].taxAssessed).toBe('0.10');
  });

  it('keeps deleted records that carry only id, tin, deleted, updatedAt and taxType', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(page([{ id: 'r9', tin: '2403100000009', deleted: true, updatedAt: '2026-12-02T09:07:43.402Z', taxType: 'PIT' }], false));
    expect((await client.listReturns()).data[0]).toEqual({ id: 'r9', tin: '2403100000009', deleted: true, updatedAt: '2026-12-02T09:07:43.402Z', taxType: 'PIT' });
  });

  it('refuses values the documentation does not list, before anything is sent', async () => {
    await expect(client.listReturns({ taxType: 'VAT' as any })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(client.listReturns({ year: 2025.5 })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(client.listReturns({ limit: 0 })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(client.listReturns({ updatedSince: 'last week' })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('follows the cursor as given, and stops rather than loops', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(page([ret('r1'), ret('r2')], true, 'c/1==')).mockResolvedValueOnce(page([ret('r3')], false));
    const ids: string[] = [];
    for await (const p of client.eachReturnPage({ year: 2025 })) ids.push(...p.data.map((d) => d.id));
    expect(ids).toEqual(['r1', 'r2', 'r3']);
    expect(new URL(String(apiCalls()[1][0])).searchParams.get('cursor')).toBe('c/1==');
    fetchMock.mockReset().mockResolvedValueOnce(token()).mockResolvedValue(page([ret('r1')], true, 'same'));
    client = new TaxAppClient();
    await expect((async () => { for await (const _ of client.eachReturnPage()) { /* drain */ } })()).rejects.toThrow(/no new cursor/);
  });

  it('reports their reasons for 403, 429 and 400', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(403, { error: { code: 'INSUFFICIENT_SCOPE', message: 'x', requestId: 'r-1' } }));
    await expect(client.listReturns()).rejects.toThrow(/has not given FINDATA that permission.*r-1/);
    fetchMock.mockResolvedValueOnce(reply(429, { error: { code: 'RATE_LIMITED', message: 'slow' } }, { 'retry-after': '12' }));
    await expect(client.listReturns()).rejects.toThrow(/in 12 seconds/);
    fetchMock.mockResolvedValueOnce(reply(400, { error: { code: 'VALIDATION_FAILED', message: 'bad year', requestId: 'r-2' } }));
    await expect(client.listReturns()).rejects.toThrow(/bad year.*r-2/);
  });

  it('refuses an answer that is not a page', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { nothing: true }));
    await expect(client.listReturns()).rejects.toThrow(/unreadable returns list page/);
  });
});
