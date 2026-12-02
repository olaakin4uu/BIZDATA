import { ServiceUnavailableException } from '@nestjs/common';
import { TaxAppClient } from './tax-app.client';

/**
 * GET /taxpayers is the one registry call the State Tax System has published. FINDATA sends only the filters it lists,
 * follows the cursor as given, and reports failures in the tax system's own terms.
 */
describe('TaxAppClient — GET /taxpayers (published)', () => {
  const published = TaxAppClient.specifiedEndpoints;   // what the tax system really specifies; tests must leave it as found
  let fetchMock: jest.Mock;
  let client: TaxAppClient;
  const reply = (status: number, body: any, headers: Record<string, string> = {}) => ({
    status, ok: status < 300, json: async () => body, headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  });
  const token = () => reply(200, { access_token: 'tok', token_type: 'Bearer', expires_in: 3600, scope: 'taxpayers.read' });
  const page = (ids: string[], hasMore: boolean, nextCursor: string | null = null) => reply(200, {
    data: ids.map((id) => ({ id, tin: `T${id}`, deleted: false, updatedAt: '2026-01-02T03:04:05.000000Z' })),
    meta: { count: ids.length, nextCursor, hasMore, asOf: '2026-12-02T08:49:11.032Z' },
  });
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

  it('the registry list and the by-TIN, by-RC and by-NIN lookups are the only calls on the published list, all needing taxpayers.read', () => {
    expect(TaxAppClient.specifiedEndpoints).toEqual([
      { method: 'GET', path: '/taxpayers', scope: 'taxpayers.read' },
      { method: 'GET', path: '/taxpayers/{tin}', scope: 'taxpayers.read' },
      { method: 'GET', path: '/taxpayers/by-rc/{rcNumber}', scope: 'taxpayers.read' },
      { method: 'GET', path: '/taxpayers/by-nin/{nin}', scope: 'taxpayers.read' },
    ]);
  });

  it('signs in for taxpayers.read and sends only the filters it was given', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(page(['4'], false));
    const r = await client.listTaxpayers({ updatedSince: '2026-01-01T00:00:00Z', limit: 100, type: 'INDIVIDUAL', status: 'ACTIVE', lga: 7 });
    expect(r.data[0].id).toBe('4');
    expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('scope')).toBe('taxpayers.read');
    const [url, init] = apiCalls()[0];
    const u = new URL(String(url));
    expect(u.pathname).toBe('/api/partner/v1/taxpayers');
    expect(Object.fromEntries(u.searchParams)).toEqual({ updatedSince: '2026-01-01T00:00:00Z', limit: '100', type: 'INDIVIDUAL', status: 'ACTIVE', lga: '7' });
    expect(init.headers.Authorization).toBe('Bearer tok');
  });

  it('sends no filters at all when none are given (their default of 100 applies)', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(page(['1'], false));
    await client.listTaxpayers();
    expect(String(apiCalls()[0][0])).toBe('https://tax.example/api/partner/v1/taxpayers');
  });

  it('refuses values the documentation does not list, before anything is sent', async () => {
    await expect(client.listTaxpayers({ type: 'PARTNERSHIP' as any })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(client.listTaxpayers({ status: 'CLOSED' as any })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(client.listTaxpayers({ limit: 0 })).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(client.listTaxpayers({ updatedSince: 'yesterday' })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps deleted records that carry only id, tin, deleted and updatedAt', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, {
      data: [{ id: '9', tin: '2403100000009', deleted: true, updatedAt: '2026-12-02T08:49:11.032Z' }],
      meta: { count: 1, nextCursor: null, hasMore: false },
    }));
    const r = await client.listTaxpayers();
    expect(r.data[0]).toEqual({ id: '9', tin: '2403100000009', deleted: true, updatedAt: '2026-12-02T08:49:11.032Z' });
  });

  it('follows the cursor exactly as given until hasMore is false', async () => {
    fetchMock.mockResolvedValueOnce(token())
      .mockResolvedValueOnce(page(['1', '2'], true, 'cur/1+=='))
      .mockResolvedValueOnce(page(['3'], false, null));
    const seen: string[] = [];
    for await (const p of client.eachTaxpayerPage({ updatedSince: '2026-01-01T00:00:00Z' })) seen.push(...p.data.map((d) => d.id));
    expect(seen).toEqual(['1', '2', '3']);
    expect(new URL(String(apiCalls()[1][0])).searchParams.get('cursor')).toBe('cur/1+==');
    expect(new URL(String(apiCalls()[1][0])).searchParams.get('updatedSince')).toBe('2026-01-01T00:00:00Z');
  });

  it('stops, rather than loops, when the cursor does not move', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValue(page(['1'], true, 'same'));
    await expect((async () => { for await (const _ of client.eachTaxpayerPage()) { /* drain */ } })())
      .rejects.toThrow(/no new cursor/);
    expect(apiCalls().length).toBeLessThanOrEqual(3);
  });

  it('reports the tax system\'s own reasons for a 403', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(403, { error: { code: 'IP_NOT_ALLOWED', message: 'x', requestId: 'r-1' } }));
    await expect(client.listTaxpayers()).rejects.toThrow(/IP address is not on the State Tax System's allow-list.*r-1/);
    fetchMock.mockReset().mockResolvedValueOnce(reply(403, { error: { code: 'INSUFFICIENT_SCOPE', message: 'x' } }));
    client = new TaxAppClient();
    fetchMock.mockResolvedValueOnce(reply(403, { error: { code: 'INSUFFICIENT_SCOPE', message: 'x' } }));
    await expect(client.listTaxpayers()).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('says to wait on a 429, using Retry-After', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(429, { error: { code: 'RATE_LIMITED', message: 'slow' } }, { 'retry-after': '30' }));
    await expect(client.listTaxpayers()).rejects.toThrow(/try again in 30 seconds/);
  });

  it('passes on a 400 with the tax system\'s message', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(400, { error: { code: 'VALIDATION_FAILED', message: 'bad cursor', requestId: 'r-2' } }));
    await expect(client.listTaxpayers()).rejects.toThrow(/bad cursor.*r-2/);
  });

  it('refuses an answer that is not a page', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { hello: 'world' }));
    await expect(client.listTaxpayers()).rejects.toThrow(/unreadable taxpayer page/);
  });

  describe('GET /taxpayers/{tin}', () => {
    const one = (extra: any = {}) => reply(200, { data: { id: '4', tin: '2403100000002', nin: '12345678901', type: 'INDIVIDUAL', status: 'ACTIVE', deleted: false, updatedAt: '2024-11-06T15:39:37.000000Z', ...extra } });

    it('reads one taxpayer, asking for taxpayers.read and putting the TIN in the path', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(one());
      const r = await client.getTaxpayerByTin(' 2403100000002 ');
      expect(r).toMatchObject({ id: '4', tin: '2403100000002', status: 'ACTIVE' });
      expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('scope')).toBe('taxpayers.read');
      expect(String(apiCalls()[0][0])).toBe('https://tax.example/api/partner/v1/taxpayers/2403100000002');
      expect(apiCalls()[0][1].method).toBe('GET');
    });

    it('treats a 404 as the tax system saying "no such record": null, not an error', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record', requestId: 'r-3' } }));
      expect(await client.getTaxpayerByTin('9999999999999')).toBeNull();
    });

    it('does not read any other failure as "not found"', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(401, { error: { code: 'UNAUTHORIZED', message: 'x' } }))
        .mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(500, {}));
      await expect(client.getTaxpayerByTin('2403100000002')).rejects.toBeInstanceOf(ServiceUnavailableException);
      client = new TaxAppClient();
      fetchMock.mockReset().mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(503, {}));
      await expect(client.getTaxpayerByTin('2403100000002')).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it('refuses an empty TIN or one that would change the path, before anything is sent', async () => {
      await expect(client.getTaxpayerByTin('')).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(client.getTaxpayerByTin('1/../2')).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('refuses an answer without a taxpayer in it', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(200, { data: null }));
      await expect(client.getTaxpayerByTin('2403100000002')).rejects.toThrow(/unreadable taxpayer/);
    });

    it('still refuses every call that is not published (registration, PAYE registration, returns)', async () => {
      await expect(client.registerTaxpayer({ registrationType: 'INDIVIDUAL', nin: '12345678901', sourceCaseId: 'c1' })).rejects.toThrow(/published specification/);
      await expect(client.registerPaye({ businessName: 'X Ltd', rcNumber: 'RC1', tin: null, sourceCaseId: 'c2' })).rejects.toThrow(/published specification/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('GET /taxpayers/by-rc/{rcNumber}', () => {
    const company = reply(200, { data: { id: '8', tin: '2403100000008', rcNumber: '1804528', type: 'CORPORATE', status: 'ACTIVE', deleted: false, updatedAt: '2024-11-06T15:39:37.000000Z' } });

    it('reads one company, passing the RC number on as given', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(company);
      const r = await client.getTaxpayerByRcNumber(' RC0001804528 ');
      expect(r).toMatchObject({ id: '8', type: 'CORPORATE' });
      expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('scope')).toBe('taxpayers.read');
      expect(String(apiCalls()[0][0])).toBe('https://tax.example/api/partner/v1/taxpayers/by-rc/RC0001804528');
    });

    it('treats a 404 as "no such record": null', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } }));
      expect(await client.getTaxpayerByRcNumber('1804528')).toBeNull();
    });

    it('passes on a 400 in the tax system\'s words and never reads it as "not found"', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(400, { error: { code: 'VALIDATION_FAILED', message: 'bad rc', requestId: 'r-9' } }));
      await expect(client.getTaxpayerByRcNumber('??')).rejects.toThrow(/bad rc.*r-9/);
    });

    it('refuses an empty RC number or one that would change the path, before anything is sent', async () => {
      await expect(client.getTaxpayerByRcNumber('')).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(client.getTaxpayerByRcNumber('1/2')).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not open the door to anything else that is not published', async () => {
      // paths the documentation has not shown, even ones shaped like the published ones
      await expect((client as any).call('GET', '/identity/resolve?nin=12345678901')).rejects.toThrow(/published specification/);
      await expect((client as any).call('GET', '/taxpayers/by-nin/1/extra')).rejects.toThrow(/published specification/);
      await expect((client as any).call('GET', '/returns?year=2026')).rejects.toThrow(/published specification/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('GET /taxpayers/by-nin/{nin} and lookup()', () => {
    const person = (extra: any = {}) => reply(200, { data: { id: '4', tin: '2403100000002', nin: '12345678901', type: 'INDIVIDUAL', status: 'ACTIVE', deleted: false, updatedAt: '2024-11-06T15:39:37.000000Z', ...extra } });
    const notFound = () => reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } });

    it('reads one individual by NIN', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(person());
      const r = await client.getTaxpayerByNin(' 12345678901 ');
      expect(r).toMatchObject({ id: '4', tin: '2403100000002' });
      expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get('scope')).toBe('taxpayers.read');
      expect(String(apiCalls()[0][0])).toBe('https://tax.example/api/partner/v1/taxpayers/by-nin/12345678901');
    });

    it('a 404 is "no such record"; an empty NIN or one with a slash is refused before anything is sent', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(notFound());
      expect(await client.getTaxpayerByNin('12345678901')).toBeNull();
      fetchMock.mockReset();
      await expect(client.getTaxpayerByNin('')).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(client.getTaxpayerByNin('1/2')).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('lookup by NIN: found gives the real TIN, 404 gives not found', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(person());
      expect(await client.lookup({ nin: '12345678901' })).toEqual({ found: true, tin: '2403100000002', taxpayerId: '4', status: 'ACTIVE' });
      fetchMock.mockResolvedValueOnce(notFound());
      expect(await client.lookup({ nin: '10987654321' })).toEqual({ found: false });
    });

    it('lookup by RC number uses the by-RC call, and a NIN wins when both are given', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(person({ type: 'CORPORATE' }));
      await client.lookup({ rcNumber: 'RC1804528' });
      expect(String(apiCalls()[0][0])).toContain('/taxpayers/by-rc/RC1804528');
      fetchMock.mockResolvedValueOnce(person());
      await client.lookup({ nin: '12345678901', rcNumber: 'RC1804528' });
      expect(String(apiCalls()[1][0])).toContain('/taxpayers/by-nin/12345678901');
    });

    it('lookup never turns a problem into "not found": deleted, merged, no TIN, a failed call', async () => {
      fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(person({ deleted: true }));
      await expect(client.lookup({ nin: '12345678901' })).rejects.toThrow(/marked deleted/);
      fetchMock.mockResolvedValueOnce(person({ mergedIntoId: '77' }));
      await expect(client.lookup({ nin: '12345678901' })).rejects.toThrow(/merged this record into another \(77\)/);
      fetchMock.mockResolvedValueOnce(person({ tin: null }));
      await expect(client.lookup({ nin: '12345678901' })).rejects.toThrow(/without a TIN/);
      fetchMock.mockResolvedValueOnce(reply(500, {}));
      await expect(client.lookup({ nin: '12345678901' })).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(client.lookup({})).rejects.toThrow(/no NIN or RC number/);
    });
  });
});
