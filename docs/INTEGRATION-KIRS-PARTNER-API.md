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
| `GET /returns` | `returns.read` | Filed returns and assessments, delta sync; one record per eeziTax assessment (MDA non-tax revenue is not included). Filters: `updatedSince`, `updatedUntil`, `limit`, `cursor`, `year`, `taxType` (PIT, PAYE, WHT, CGT, STAMP_DUTY, LEVY, OTHER), `tin`, `taxpayerId`, `rcNumber`. Money fields (`grossIncome`, `assessableIncome`, `reliefsAndDeductions`, `chargeableIncome`, `taxAssessed`) are decimal text. A deleted record may carry only `id`, `tin`, `deleted`, `updatedAt`, `taxType`. Same page, paging and error format as `/taxpayers`. |
| `GET /payments` | `payments.read` | Tax payments, delta sync. Filters: `updatedSince`, `updatedUntil`, `limit`, `cursor`, `taxType` (PIT, PAYE, WHT, CGT, STAMP_DUTY, LEVY, OTHER), `year`, `status` (PENDING, CONFIRMED, REVERSED, REFUNDED; eeziTax itself records only PENDING and CONFIRMED), `tin`, `taxpayerId`, `rcNumber`. `amountPaid` is decimal text. A deleted record may carry only `id`, `tin`, `deleted`, `updatedAt`, `taxType`. Same page, paging and error format as `/taxpayers`. |
| `GET /identity/resolve` | `taxpayers.read` | Is this person or business already registered? Exactly one of `nin`, `rcNumber`, `tin`. An unknown identifier is `200 { "matched": false }`, never an error. A match returns `matched`, `taxpayerId`, `tin`, `status`, `type`, `legalForm`, `nameMatchHint` (masked) and `resolvedAt`. |
| `POST /identity/resolve/bulk` | `taxpayers.read` | `{ items: [{ ref, nin or rcNumber }] }`, up to 500 (413 above). Reply `{ data: [one result per item, in order], meta: { count } }`; a bad item gets an `error` entry (`INVALID_ITEM`) and the batch continues. |

Scopes the tax system lists: `taxpayers.read` (registry and identity lookups), `returns.read`, `payments.read`,
`registrations.write`.

## Not yet published (so switched off in FINDATA)

Registration: `/taxpayers/registrations`, `/paye/registrations` and their bulk forms. Until their documentation
specifies them, FINDATA cannot register anyone (individuals, business names, PAYE). FINDATA's "is this person already
registered?" check uses `/identity/resolve` (published).

Settings: `TAX_APP_BASE_URL`, `TAX_APP_CLIENT_ID`, `TAX_APP_CLIENT_SECRET`. See INTEGRATION-TAX-REGISTRATION.md.
