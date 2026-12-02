import { ServiceUnavailableException } from '@nestjs/common';
import { TaxAppClient } from './tax-app.client';

/** GET /payments: documented filters only, amounts passed on as text, cursor followed as given, their error terms. */
describe('TaxAppClient — GET /payments (published)', () => {
  const published = TaxAppClient.specifiedEndpoints;
  let fetchMock: jest.Mock;
  let client: TaxAppClient;
  const reply = (status: number, body: any, headers: Record<string, string> = {}) => ({
    status, ok: status < 300, json: async () => body, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  });
  const token = () => reply(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600, scope: 'payments.read' });
  const pay = (id: string, extra: any = {}) => ({
    id, taxpayerId: 'TP-1', tin: '2403100000002', taxType: 'PIT', year: 2025, period: '2025', amountPaid: '170.00', currency: 'NGN',
    reference: 'RCPT-1', status: 'CONFIRMED', paymentChannel: 'REMITA', deleted: false, updatedAt: '2026-12-02T09:08:43.974Z', ...extra,
  });
  const page = (items: any[], hasMore: boolean, nextCursor: string | null = null) =>
    reply(200, { data: items, meta: { count: items.length, nextCursor, hasMore, asOf: '2026-12-02T09:08:43.974Z' } });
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

  it('is on the published list and needs the payments.read permission', () => {
    expect(TaxAppClient.specifiedEndpoints).toContainEqual({ method: 'GET', path: '/payments', scope: 'payments.read' });
  });

  it('signs in for payments.read and sends only the filters it was given', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(page([pay('p1')], false));
    const r = await client.listPayments({ updatedSince: '2026-01-01T00:00:00Z', taxType: 'PAYE', year: 2025, status: 'CONFIRMED', rcNumber: 'RC1', limit: 100 });
    expect(r.data[0].id).toBe('p1');
    expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('scope')).toBe('payments.read');
    const u = new URL(String(apiCalls()[0][0]));
    expect(u.pathname).toBe('/api/partner/v1/payments');
    expect(Object.fromEntries(u.searchParams)).toEqual({ updatedSince: '2026-01-01T00:00:00Z', taxType: 'PAYE', year: '2025', status: 'CONFIRMED', rcNumber: 'RC1', limit: '100' });
  });

  it('passes the amount on exactly as the text it arrives in', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(page([pay('p1', { amountPaid: '4200000.00' })], false));
    const r = await client.listPayments();
    expect(typeof r.data[0].amountPaid).toBe('string');
    expect(r.data[0].amountPaid).toBe('4200000.00');
  });

  it('keeps reversed and refunded payments, and deleted records that carry only id, tin, deleted, updatedAt and taxType', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(page([
      pay('p2', { status: 'REVERSED' }), pay('p3', { status: 'REFUNDED' }),
      { id: 'p9', tin: '2403100000009', deleted: true, updatedAt: '2026-12-02T09:08:43.974Z', taxType: 'PIT' },
    ], false));
    const r = await client.listPayments();
    expect(r.data.map((d) => d.status ?? null)).toEqual(['REVERSED', 'REFUNDED', null]);
    expect(r.data[2]).toEqual({ id: 'p9', tin: '2403100000009', deleted: true, updatedAt: '2026-12-02T09:08:43.974Z', taxType: 'PIT' });
  });

  it('refuses values the documentation does not list, before anything is sent', async () => {
    await expect(client.listPayments({ taxType: 'VAT' as any })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(client.listPayments({ status: 'PAID' as any })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(client.listPayments({ year: 2025.5 })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(client.listPayments({ limit: 0 })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(client.listPayments({ updatedUntil: 'soon' })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('follows the cursor as given, and stops rather than loops', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(page([pay('p1'), pay('p2')], true, 'c/1==')).mockResolvedValueOnce(page([pay('p3')], false));
    const ids: string[] = [];
    for await (const p of client.eachPaymentPage({ year: 2025 })) ids.push(...p.data.map((d) => d.id));
    expect(ids).toEqual(['p1', 'p2', 'p3']);
    expect(new URL(String(apiCalls()[1][0])).searchParams.get('cursor')).toBe('c/1==');
    fetchMock.mockReset().mockResolvedValueOnce(token()).mockResolvedValue(page([pay('p1')], true, 'same'));
    client = new TaxAppClient();
    await expect((async () => { for await (const _ of client.eachPaymentPage()) { /* drain */ } })()).rejects.toThrow(/no new cursor/);
  });

  it('reports their reasons for 403, 429 and 400', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(403, { error: { code: 'IP_NOT_ALLOWED', message: 'x', requestId: 'r-1' } }));
    await expect(client.listPayments()).rejects.toThrow(/IP address is not on the State Tax System's allow-list.*r-1/);
    fetchMock.mockResolvedValueOnce(reply(429, { error: { code: 'RATE_LIMITED', message: 'slow' } }, { 'retry-after': '9' }));
    await expect(client.listPayments()).rejects.toThrow(/in 9 seconds/);
    fetchMock.mockResolvedValueOnce(reply(400, { error: { code: 'VALIDATION_FAILED', message: 'bad cursor', requestId: 'r-2' } }));
    await expect(client.listPayments()).rejects.toThrow(/bad cursor.*r-2/);
  });

  it('refuses an answer that is not a page', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { nothing: true }));
    await expect(client.listPayments()).rejects.toThrow(/unreadable payments list page/);
  });
});
