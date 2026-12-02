import { TaxAppClient } from './tax-app.client';

/** For tests only: pretend the State Tax System has published every call FINDATA's client knows about. */
export function allowEveryKnownEndpoint(): void {
  TaxAppClient.specifiedEndpoints = [
    { method: 'GET', path: '/taxpayers', scope: 'taxpayers.read' },
    { method: 'GET', path: '/taxpayers/{tin}', scope: 'taxpayers.read' },
    { method: 'GET', path: '/taxpayers/by-rc/{rcNumber}', scope: 'taxpayers.read' },
    { method: 'GET', path: '/taxpayers/by-nin/{nin}', scope: 'taxpayers.read' },
    { method: 'GET', path: '/returns', scope: 'returns.read' },
    { method: 'GET', path: '/payments', scope: 'payments.read' },
    { method: 'GET', path: '/identity/resolve', scope: 'taxpayers.read' },
    { method: 'POST', path: '/identity/resolve/bulk', scope: 'taxpayers.read' },
    { method: 'POST', path: '/taxpayers/registrations', scope: 'registrations.write' },
    { method: 'POST', path: '/taxpayers/registrations/bulk', scope: 'registrations.write' },
    { method: 'POST', path: '/paye/registrations', scope: 'registrations.write' },
    { method: 'POST', path: '/paye/registrations/bulk', scope: 'registrations.write' },
    { method: 'GET', path: '/registrations', scope: 'registrations.write' },
    { method: 'GET', path: '/registrations/{registrationId}', scope: 'registrations.write' },
    { method: 'GET', path: '/sync/manifest', scope: 'taxpayers.read returns.read payments.read' },
    { method: 'GET', path: '/health', scope: null },
  ];
}

export function forgetSpecifiedEndpoints(): void {
  TaxAppClient.specifiedEndpoints = [];
}
