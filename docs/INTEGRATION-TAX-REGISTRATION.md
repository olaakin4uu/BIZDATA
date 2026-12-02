> **Update (2 Dec 2026): the tax system's published specification replaces what is described below.** Registration is a
> *request*: every one waits for a KIRS officer's approval, no TIN is returned until they decide, and the decision is read
> back from `GET /registrations`. Required fields, headers and replies are in `INTEGRATION-KIRS-PARTNER-API.md`, which wins
> wherever the two differ.

# Registering taxpayers who are not in the tax net (BIZDATA → Tax App)

FINDATA finds people and businesses that earn money but are not in the State tax
register. **FINDATA never issues a TIN or PAYE number itself.** It asks the State
Tax System, and uses only what the Tax System returns.

## Flow (Tax Net → Register)

1. Staff click **Register** on a taxpayer with no TIN (or run **Auto-register**).
2. FINDATA asks the Tax System whether the taxpayer exists:
   `GET {TAX_APP_BASE_URL}/identity/resolve?nin=…` (individuals) or `?rcNumber=…`.
3. Outcome:

| Tax System says | FINDATA does |
|---|---|
| `matched: true` + `tin` | Links that real TIN. Nothing is registered. |
| `matched: false` (a clean no-match) | Calls the registration endpoint below. |
| Registered now (`tin` returned) | Stores the TIN. |
| `status: PENDING_APPROVAL` | Stores nothing. Running Register again later finds and links the TIN once approved. |
| Error, timeout, or link not configured | **Nothing is changed.** A failed lookup is never treated as "not registered". |

Limited liability companies are not registered for income tax (a federal tax);
they go to **Register PAYE** (see INTEGRATION-PAYE.md). Taxpayers with no NIN and
no RC number cannot be checked and are refused until their identity is resolved.

## Registration endpoint — individuals and business names (personal income tax)

```
POST {TAX_APP_BASE_URL}/taxpayers/registrations
x-api-key: {TAX_APP_API_KEY}
Idempotency-Key: <uuid>
```

```jsonc
{
  "registrationType": "INDIVIDUAL",      // INDIVIDUAL | BUSINESS_NAME (sole trader / partnership)
  "taxType": "PIT",
  "firstName": "Amina", "middleName": null, "lastName": "Yusuf",
  "dateOfBirth": "1988-04-02",
  "businessName": null,                  // set for BUSINESS_NAME
  "nin": "12345678901",                  // BVN is never sent
  "rcNumber": null,                      // CAC business-name / RC number if there is one
  "phone": null, "email": null, "address": null, "stateOfResidence": "Kano",
  "sector": null, "businessType": null,
  "sourceSystem": "FINDATA",
  "sourceCaseId": "<BIZDATA taxpayer id>"
}
```

Replies FINDATA understands:

| Status | Body | Meaning |
|---|---|---|
| 200 / 201 | `{ "tin": "…", "taxpayerId": "TP-…", "registeredAt": "…" }` | Registered. |
| 202 (or any 2xx) | `{ "status": "PENDING_APPROVAL", "taxpayerId": "TP-…" }` | Held for an officer. |
| 409 | `{ "tin": "…", "taxpayerId": "TP-…" }` | Already registered — FINDATA links to it. |

A TIN returned for a taxpayer is refused if another FINDATA record already holds
that TIN (possible duplicate record — reviewed by staff, never auto-merged).

## Settings

```
TAX_APP_BASE_URL=https://<tax-system-host>/api/partner/v1
# sign in with OAuth 2.0 client credentials (the eeziTax partner API), ...
TAX_APP_CLIENT_ID=<client id issued to FINDATA>
TAX_APP_CLIENT_SECRET=<client secret>
# ... or, if the tax system issues a static key instead:
# TAX_APP_API_KEY=<key issued to FINDATA, registration scope>
```

With a client id and secret, FINDATA gets a one-hour bearer token from `{TAX_APP_BASE_URL}/oauth/token` (form body,
`grant_type=client_credentials`) and keeps it until a minute before it expires. It asks for one scope per call:
`taxpayers.read` for the identity lookups, `registrations.write` for registrations. The tax system limits that
endpoint to 30 calls a minute per IP address, and answers 403 when the calling IP is not on the client's allow-list
(FINDATA's server IP must be given to the tax system first).

Without both, registration (single, bulk and PAYE) is refused with a clear
message. Every action is written to the audit log; TINs are not written to it.

## Handing over the list in bulk (Tax Net → "Hand over to the State Tax System")

The list is: reportable (§29) taxpayers with no TIN — individuals with a NIN, business names
with an RC / business-name number (income tax), and limited liability companies observed
earning and not PAYE-registered (staff PAYE). Bank-observed income amounts are never included.

Three ways, usable together:

1. **Excel download** (watermarked, audit-logged, needs a role allowed to see NINs). The tax
   system's staff register the people through their normal process and return the file with the
   `TIN (tax system fills in)` / `PAYE number (tax system fills in)` columns filled. The
   `FINDATA ref` column must stay unchanged. **Load returned numbers** previews first (dry run),
   then stores the numbers. Rows that are blank, unknown, malformed, a repeated TIN, or a TIN held
   by another FINDATA record are refused and listed; nothing is merged automatically.
2. **Send to the tax system** (needs the settings below). FINDATA looks the batch up first and
   registers only those the tax system answers "not found" for. Highest earners first, up to
   2,000 per click, 500 per request. A person the tax system gives no answer for is never
   registered. The send stops at the first failed batch and reports why.

### Bulk calls the tax system must provide for option 2

```
POST {TAX_APP_BASE_URL}/identity/resolve/bulk         (≤ 500 items)
  { "items": [ { "ref": "<FINDATA id>", "nin": "…" }  |  { "ref": "…", "rcNumber": "…" } ] }
  → { "results": [ { "ref": "…", "matched": true, "tin": "…", "taxpayerId": "TP-…" } | { "ref": "…", "matched": false } ] }

POST {TAX_APP_BASE_URL}/taxpayers/registrations/bulk  (≤ 500 items; same fields as the single call)
  → { "results": [ { "sourceCaseId": "<FINDATA id>", "status": "REGISTERED" | "ALREADY_REGISTERED" | "PENDING_APPROVAL" | "ERROR",
                     "tin": "…", "taxpayerId": "TP-…", "error": { "message": "…" } } ] }

POST {TAX_APP_BASE_URL}/paye/registrations/bulk       (≤ 500 items; same fields as the single call)
  → { "results": [ { "sourceCaseId": "<FINDATA id>", "payeRegNumber": "…", "employerId": "EMP-…" } | { "sourceCaseId": "…", "error": { "message": "…" } } ] }
```

A result missing for an item counts as failed, never as "not registered". A non-2xx reply fails the
whole batch and nothing in it is applied. FINDATA only ever stores a TIN / PAYE number that the
tax system returned (or that came back in the returned Excel).

Settings: `TAX_APP_BASE_URL` and either `TAX_APP_CLIENT_ID` + `TAX_APP_CLIENT_SECRET` or `TAX_APP_API_KEY`.
