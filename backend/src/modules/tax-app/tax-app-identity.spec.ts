import { ServiceUnavailableException } from '@nestjs/common';
import { TaxAppClient } from './tax-app.client';

/**
 * /identity/resolve answers "is this person or business already registered?": exactly one of nin, rcNumber or tin, an
 * unknown identifier is 200 { matched: false } and never an error. The bulk form takes up to 500 and answers under `data`.
 */
describe('TaxAppClient — /identity/resolve (published)', () => {
  const published = TaxAppClient.specifiedEndpoints;
  let fetchMock: jest.Mock;
  let client: TaxAppClient;
  const reply = (status: number, body: any, headers: Record<string, string> = {}) => ({
    status, ok: status < 300, json: async () => body, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  });
  const token = () => reply(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600, scope: 'taxpayers.read' });
  const hit = (extra: any = {}) => reply(200, { matched: true, taxpayerId: '4', tin: '2403100000002', status: 'ACTIVE', type: 'INDIVIDUAL', legalForm: 'SOLE_PROPRIETOR', nameMatchHint: 'AH*** IS**', resolvedAt: '2026-12-02T09:09:41.527Z', ...extra });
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

  it('asks with exactly one identifier, the NIN first, and signs in for taxpayers.read', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(hit());
    expect(await client.lookup({ nin: '12345678901', rcNumber: 'RC1', tin: '2403100000002' }))
      .toEqual({ found: true, tin: '2403100000002', taxpayerId: '4', status: 'ACTIVE' });
    expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('scope')).toBe('taxpayers.read');
    const u = new URL(String(apiCalls()[0][0]));
    expect(u.pathname).toBe('/api/partner/v1/identity/resolve');
    expect(Object.fromEntries(u.searchParams)).toEqual({ nin: '12345678901' });
  });

  it('uses the RC number, then the TIN, when there is nothing before it', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValue(hit());
    await client.lookup({ rcNumber: 'RC1804528' });
    await client.lookup({ tin: '2403100000002' });
    expect(Object.fromEntries(new URL(String(apiCalls()[0][0])).searchParams)).toEqual({ rcNumber: 'RC1804528' });
    expect(Object.fromEntries(new URL(String(apiCalls()[1][0])).searchParams)).toEqual({ tin: '2403100000002' });
  });

  it('an unknown identifier is a clean "not found" (a 200), not an error', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { matched: false }));
    expect(await client.lookup({ nin: '10987654321' })).toEqual({ found: false });
  });

  it('nothing to look up, a failed call and an unreadable answer all throw: none is read as "not registered"', async () => {
    await expect(client.lookup({})).rejects.toThrow(/no NIN, RC number or TIN/);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(500, {}));
    await expect(client.lookup({ nin: '12345678901' })).rejects.toBeInstanceOf(ServiceUnavailableException);
    fetchMock.mockResolvedValueOnce(reply(200, { hello: 'world' }));
    await expect(client.lookup({ nin: '12345678901' })).rejects.toThrow(/unreadable lookup answer/);
    fetchMock.mockResolvedValueOnce(reply(200, { matched: true }));                // a match without a TIN
    await expect(client.lookup({ nin: '12345678901' })).rejects.toThrow(/unreadable lookup answer/);
  });

  it('reports their reasons for 400, 403 and 429', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(400, { error: { code: 'VALIDATION_FAILED', message: 'give exactly one', requestId: 'r-1' } }));
    await expect(client.lookup({ nin: 'x' })).rejects.toThrow(/give exactly one.*r-1/);
    fetchMock.mockResolvedValueOnce(reply(403, { error: { code: 'IP_NOT_ALLOWED', message: 'x' } }));
    await expect(client.lookup({ nin: 'x' })).rejects.toThrow(/allow-list/);
    fetchMock.mockResolvedValueOnce(reply(429, { error: { code: 'RATE_LIMITED', message: 'x' } }, { 'retry-after': '20' }));
    await expect(client.lookup({ nin: 'x' })).rejects.toThrow(/in 20 seconds/);
  });

  describe('POST /identity/resolve/bulk', () => {
    it('sends { items: [{ ref, nin | rcNumber }] } and reads the answers under data', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { data: [
        { ref: 'a', matched: true, taxpayerId: '4', tin: '2403100000002' },
        { ref: 'b', matched: false },
      ], meta: { count: 2 } }));
      const out = await client.lookupBulk([{ ref: 'a', nin: '12345678901', rcNumber: 'RC9' }, { ref: 'b', nin: null, rcNumber: 'RC1804528' }]);
      expect(JSON.parse(apiCalls()[0][1].body)).toEqual({ items: [{ ref: 'a', nin: '12345678901' }, { ref: 'b', rcNumber: 'RC1804528' }] });
      expect(apiCalls()[0][1].method).toBe('POST');
      expect(out.get('a')).toEqual({ ref: 'a', found: true, tin: '2403100000002', taxpayerId: '4' });
      expect(out.get('b')).toEqual({ ref: 'b', found: false });
    });

    it('an item the tax system rejected stays unanswered: it is never turned into "not found"', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { data: [
        { ref: 'a', error: { code: 'INVALID_ITEM', message: 'bad nin' } }, { ref: 'b', matched: true, tin: '2403100000003' },
      ], meta: { count: 2 } }));
      const out = await client.lookupBulk([{ ref: 'a', nin: 'bad' }, { ref: 'b', nin: '12345678901' }]);
      expect(out.has('a')).toBe(false);
      expect(out.get('b')).toMatchObject({ found: true, tin: '2403100000003' });
    });

    it('refuses more than 500 before sending, and reports a 413', async () => {
      const many = Array.from({ length: 501 }, (_, i) => ({ ref: `r${i}`, nin: '12345678901' }));
      await expect(client.lookupBulk(many)).rejects.toThrow(/at most 500/);
      expect(fetchMock).not.toHaveBeenCalled();
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(413, { error: { code: 'VALIDATION_FAILED', message: 'too many' } }));
      await expect(client.lookupBulk([{ ref: 'a', nin: '12345678901' }])).rejects.toThrow(/larger than the State Tax System accepts/);
    });

    it('an answer without a data list is refused', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { results: [] }));
      await expect(client.lookupBulk([{ ref: 'a', nin: '12345678901' }])).rejects.toThrow(/unreadable batch answer/);
    });
  });
});
