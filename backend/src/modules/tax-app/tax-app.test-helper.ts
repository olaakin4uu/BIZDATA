import { TaxAppClient } from './tax-app.client';

/** For tests only: pretend the State Tax System has published every call FINDATA's client knows about. */
export function allowEveryKnownEndpoint(): void {
  TaxAppClient.specifiedEndpoints = [
    { method: 'GET', path: '/identity/resolve' },
    { method: 'POST', path: '/identity/resolve/bulk' },
    { method: 'POST', path: '/taxpayers/registrations' },
    { method: 'POST', path: '/taxpayers/registrations/bulk' },
    { method: 'POST', path: '/paye/registrations' },
    { method: 'POST', path: '/paye/registrations/bulk' },
  ];
}

export function forgetSpecifiedEndpoints(): void {
  TaxAppClient.specifiedEndpoints = [];
}
