import { ServiceUnavailableException } from '@nestjs/common';
import { TaxNetService } from './tax-net.service';

/** The connection check is read-only: it asks for health and the record counts, and says in words what went wrong. */
describe('TaxNetService.taxSystemStatus', () => {
  let audit: { log: jest.Mock }; let client: any; let svc: TaxNetService;
  const manifest = { asOf: '2026-12-02T09:14:48.031Z', taxpayers: { records: 10, deleted: 1, active: 9, latestUpdatedAt: null } };

  beforeEach(() => {
    process.env.TAX_APP_BASE_URL = 'https://tax.example/api/partner/v1';
    audit = { log: jest.fn() };
    client = {
      isConfigured: jest.fn(() => true),
      health: jest.fn(async () => ({ status: 'ok', environment: 'sandbox', version: 'v1', time: 't' })),
      getSyncManifest: jest.fn(async () => manifest),
      registerTaxpayer: jest.fn(), registerPaye: jest.fn(), lookup: jest.fn(),
    };
    svc = new TaxNetService({} as any, audit as any, {} as any, {} as any, client);
  });
  afterEach(() => { delete process.env.TAX_APP_BASE_URL; });

  it('reports reachable and signed in, with the record counts, and calls nothing that changes anything', async () => {
    const r = await svc.taxSystemStatus('s1');
    expect(r.health).toMatchObject({ ok: true, environment: 'sandbox', status: 'ok' });
    expect(r.manifest).toMatchObject({ ok: true, taxpayers: manifest.taxpayers });
    expect(r.address).toBe('https://tax.example/api/partner/v1');
    expect(client.registerTaxpayer).not.toHaveBeenCalled(); expect(client.registerPaye).not.toHaveBeenCalled(); expect(client.lookup).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: 'CHECK_TAX_SYSTEM', staffId: 's1' }));
  });

  it('says why the sign-in failed, while still reporting the tax system reachable', async () => {
    client.getSyncManifest.mockRejectedValueOnce(new ServiceUnavailableException("The State Tax System refused the sign-in: this server's IP address is not on its allow-list."));
    const r = await svc.taxSystemStatus();
    expect(r.health?.ok).toBe(true);
    expect(r.manifest).toEqual({ ok: false, message: expect.stringContaining('allow-list') });
  });

  it('says so when the tax system cannot be reached', async () => {
    client.health.mockRejectedValueOnce(new ServiceUnavailableException('The State Tax System did not respond.'));
    const r = await svc.taxSystemStatus();
    expect(r.health).toEqual({ ok: false, message: 'The State Tax System did not respond.' });
  });

  it('when no credentials are set it still checks health, but does not try to sign in', async () => {
    client.isConfigured.mockReturnValue(false);
    const r = await svc.taxSystemStatus();
    expect(r.configured).toBe(false);
    expect(r.health?.ok).toBe(true);
    expect(r.manifest).toBeNull();
    expect(client.getSyncManifest).not.toHaveBeenCalled();
  });
});
