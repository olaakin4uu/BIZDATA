# KIRS eeziTax partner API: what is published, and what FINDATA calls

Documentation: https://etax.kirs.gov.ng/api/partner/v1/docs (Swagger UI, Kano State Internal Revenue Service).

**Rule: FINDATA calls only what is published there.** The list is `TaxAppClient.specifiedEndpoints` in
`backend/src/modules/tax-app/tax-app.client.ts`. A call that is not on it is refused inside FINDATA and nothing is
sent. An endpoint is added only when its documentation (path, parameters, reply fields) has been read.

## Published and used

| Call | Scope | Notes |
|---|---|---|
| `POST /oauth/token` | none | OAuth 2.0 client credentials. Form body (or HTTP Basic). 30 calls a minute per IP. Tokens last one hour. Scopes not held are left out of the answer. Errors are OAuth-style (`error`, `error_description`); 403 = IP not on the client's allow-list. |
| `GET /taxpayers` | `taxpayers.read` | Registry, delta sync. Filters: `updatedSince` (strictly greater), `updatedUntil` (inclusive), `limit` (default 100), `cursor` (meta.nextCursor unchanged), `type` (INDIVIDUAL, CORPORATE), `status` (ACTIVE, DORMANT, DEREGISTERED, SUSPENDED), `lga` (Kano LGA code). Reply `{ data: [...], meta: { count, nextCursor, hasMore, asOf } }`. Deleted records are always included and may carry only `id`, `tin`, `deleted`, `updatedAt`. **There is no filter by NIN, TIN or RC number**, so a single person cannot be looked up with it. Errors: `{ error: { code, message, details, requestId } }`; 403 is `INSUFFICIENT_SCOPE` or `IP_NOT_ALLOWED`; 429 carries `Retry-After`. |
| `GET /taxpayers/{tin}` | `taxpayers.read` | One taxpayer by TIN, same fields as the list, reply `{ data: {...} }`. 404 = no such record (a real answer, not an error). 401 for a missing, expired or invalid token. |
| `GET /taxpayers/by-rc/{rcNumber}` | `taxpayers.read` | One company by CAC RC number, with or without "RC"; leading zeros ignored. Same reply as by TIN; 404 = no such record; 400 for a malformed request. |
| `GET /taxpayers/by-nin/{nin}` | `taxpayers.read` | One individual by NIN. Same reply; 404 = no such record; 400 for a malformed request. |

Scopes the tax system lists: `taxpayers.read` (registry and identity lookups), `returns.read`, `payments.read`,
`registrations.write`.

## Not yet published (so switched off in FINDATA)

`/identity/resolve` (and its bulk form; FINDATA's own lookup now uses by-NIN and by-RC instead), `/taxpayers/registrations`, `/paye/registrations` (and bulk forms),
`/returns`, `/payments`. Until their documentation specifies them, FINDATA cannot look a person up by NIN, register
anyone, or read returns and payments through the API.

Settings: `TAX_APP_BASE_URL`, `TAX_APP_CLIENT_ID`, `TAX_APP_CLIENT_SECRET`. See INTEGRATION-TAX-REGISTRATION.md.
