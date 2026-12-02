import { ServiceUnavailableException } from '@nestjs/common';
import { TaxAppClient } from './tax-app.client';
import { allowEveryKnownEndpoint, forgetSpecifiedEndpoints } from './tax-app.test-helper';

/**
 * The eeziTax partner API signs clients in with OAuth 2.0 client credentials. A failed sign-in must never be read as
 * "not registered", and a call must ask for the scope it needs, no more.
 */
describe('TaxAppClient — OAuth client credentials', () => {
  let fetchMock: jest.Mock;
  let client: TaxAppClient;
  const reply = (status: number, body: any) => ({ status, ok: status < 300, json: async () => body });
  const token = (value = 'tok-1', expires = 3600) => reply(200, { access_token: value, token_type: 'Bearer', expires_in: expires });
  const callsTo = (suffix: string) => fetchMock.mock.calls.filter((c) => String(c[0]).endsWith(suffix));

  beforeEach(() => {
    allowEveryKnownEndpoint();
    process.env.TAX_APP_BASE_URL = 'https://tax.example/api/partner/v1';
    process.env.TAX_APP_CLIENT_ID = 'findata';
    process.env.TAX_APP_CLIENT_SECRET = 's3cret';
    delete process.env.TAX_APP_API_KEY;
    client = new TaxAppClient();
    fetchMock = jest.fn(); (global as any).fetch = fetchMock;
  });
  afterEach(() => {
    forgetSpecifiedEndpoints();
    delete process.env.TAX_APP_BASE_URL; delete process.env.TAX_APP_CLIENT_ID; delete process.env.TAX_APP_CLIENT_SECRET; delete process.env.TAX_APP_API_KEY;
  });

  it('is configured by a client id and secret alone, or by an API key alone, and by nothing else', () => {
    expect(client.isConfigured()).toBe(true);
    delete process.env.TAX_APP_CLIENT_SECRET;
    expect(client.isConfigured()).toBe(false);
    process.env.TAX_APP_API_KEY = 'k';
    expect(client.isConfigured()).toBe(true);
  });

  it('signs in for the lookup scope, then sends the bearer token', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } }));
    expect(await client.lookup({ nin: '12345678901' })).toEqual({ found: false });
    const [url, init] = callsTo('/oauth/token')[0];
    expect(url).toBe('https://tax.example/api/partner/v1/oauth/token');
    const form = new URLSearchParams(init.body);
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.get('scope')).toBe('taxpayers.read');
    expect(form.get('client_id')).toBe('findata');
    expect(form.get('client_secret')).toBe('s3cret');
    const lookup = callsTo('/taxpayers/by-nin/12345678901')[0][1];
    expect(lookup.headers.Authorization).toBe('Bearer tok-1');
    expect(lookup.headers['x-api-key']).toBeUndefined();
  });

  it('asks for the registration scope only when registering', async () => {
    fetchMock
      .mockResolvedValueOnce(token('tok-write'))
      .mockResolvedValueOnce(reply(201, { status: 'REGISTERED', tin: '01234567-0001', taxpayerId: 'TP-1' }));
    const r = await client.registerTaxpayer({ registrationType: 'INDIVIDUAL', nin: '12345678901', sourceCaseId: 'c1' });
    expect(r.tin).toBe('01234567-0001');
    expect(new URLSearchParams(callsTo('/oauth/token')[0][1].body).get('scope')).toBe('registrations.write');
    expect(callsTo('/taxpayers/registrations')[0][1].headers.Authorization).toBe('Bearer tok-write');
  });

  it('keeps a token for its hour: two calls, one sign-in', async () => {
    fetchMock.mockResolvedValueOnce(token()).mockResolvedValue(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } }));
    await client.lookup({ nin: '12345678901' });
    await client.lookup({ rcNumber: 'RC1' });
    expect(callsTo('/oauth/token')).toHaveLength(1);
  });

  it('signs in again once the token is about to expire', async () => {
    fetchMock.mockResolvedValueOnce(token('old', 30)).mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } }))
      .mockResolvedValueOnce(token('new')).mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } }));
    await client.lookup({ nin: '12345678901' });
    await client.lookup({ nin: '12345678901' });
    expect(callsTo('/oauth/token')).toHaveLength(2);
    expect(fetchMock.mock.calls[3][1].headers.Authorization).toBe('Bearer new');
  });

  it('gets a new token and tries once more when a token is turned down', async () => {
    fetchMock.mockResolvedValueOnce(token('stale')).mockResolvedValueOnce(reply(401, {}))
      .mockResolvedValueOnce(token('fresh')).mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } }));
    expect(await client.lookup({ nin: '12345678901' })).toEqual({ found: false });
    expect(callsTo('/oauth/token')).toHaveLength(2);
  });

  it('names the allow-list when the tax system answers 403', async () => {
    fetchMock.mockResolvedValue(reply(403, { error: 'access_denied', error_description: 'IP not allowed' }));
    await expect(client.lookup({ nin: '12345678901' })).rejects.toThrow(/IP address is not on its allow-list/);
  });

  it('names the missing permission when the scope is not held', async () => {
    fetchMock.mockResolvedValue(reply(400, { error: 'invalid_scope', error_description: 'none of the requested scopes is held' }));
    await expect(client.registerTaxpayer({ registrationType: 'INDIVIDUAL', nin: '12345678901', sourceCaseId: 'c1' }))
      .rejects.toThrow(/permission "registrations.write"/);
    expect(callsTo('/taxpayers/registrations')).toHaveLength(0);
  });

  it('refuses to go on when the answer leaves the asked-for scope out', async () => {
    fetchMock.mockResolvedValue(reply(200, { access_token: 't', expires_in: 3600, scope: 'returns.read' }));
    await expect(client.lookup({ nin: '12345678901' })).rejects.toThrow(/did not grant the permission "taxpayers.read"/);
    expect(callsTo('/taxpayers/by-nin/12345678901')).toHaveLength(0);
  });

  it('says to wait when sign-ins are rate limited', async () => {
    fetchMock.mockResolvedValue({ status: 429, ok: false, headers: { get: () => '45' }, json: async () => ({}) });
    await expect(client.lookup({ nin: '12345678901' })).rejects.toThrow(/try again in 45 seconds/);
  });

  it('a refused sign-in stops everything: it throws and never calls the registration endpoint', async () => {
    fetchMock.mockResolvedValue(reply(401, { error: 'invalid_client' }));
    await expect(client.registerTaxpayer({ registrationType: 'INDIVIDUAL', nin: '12345678901', sourceCaseId: 'c1' }))
      .rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(callsTo('/taxpayers/registrations')).toHaveLength(0);
  });

  it('an unreachable sign-in endpoint also stops everything', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(client.lookup({ nin: '12345678901' })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('calls only what the tax system has published: an unlisted path is refused before anything is sent', async () => {
    TaxAppClient.specifiedEndpoints = [{ method: 'GET', path: '/taxpayers/by-nin/{nin}', scope: 'taxpayers.read' }];
    await expect(client.registerTaxpayer({ registrationType: 'INDIVIDUAL', nin: '12345678901', sourceCaseId: 'c1' }))
      .rejects.toThrow(/not in the State Tax System's published specification/);
    expect(fetchMock).not.toHaveBeenCalled();           // no sign-in either: nothing leaves FINDATA
    forgetSpecifiedEndpoints();
    await expect(client.lookup({ nin: '12345678901' })).rejects.toThrow(/published specification/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps working with a static API key when no client id is set', async () => {
    delete process.env.TAX_APP_CLIENT_ID; delete process.env.TAX_APP_CLIENT_SECRET; process.env.TAX_APP_API_KEY = 'key-1';
    fetchMock.mockResolvedValueOnce(reply(404, { error: { code: 'NOT_FOUND', message: 'No such record' } }));
    await client.lookup({ nin: '12345678901' });
    expect(callsTo('/oauth/token')).toHaveLength(0);
    expect(fetchMock.mock.calls[0][1].headers['x-api-key']).toBe('key-1');
  });
});
