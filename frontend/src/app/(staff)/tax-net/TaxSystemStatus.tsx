'use client';
import { useState } from 'react';
import { taxNetApi } from '@/lib/api/taxNet';
import { extractErrorMessage } from '@/lib/utils';
import { Button } from '@/components/Button';

type Status = Awaited<ReturnType<typeof taxNetApi.taxSystemStatus>>;
type Counts = { records: number; deleted: number; active: number } | null | undefined;

const Count = ({ label, c }: { label: string; c: Counts }) =>
  c ? <span className="mr-4"><strong>{c.records.toLocaleString()}</strong> {label} <span className="text-slate-500">({c.active.toLocaleString()} active, {c.deleted.toLocaleString()} deleted)</span></span> : null;

/**
 * A safe first test of the link to the State Tax System. It asks only for their health and their record counts: it
 * registers nothing and links nothing. A wrong secret, an address not on their allow-list or a missing permission is
 * shown here in plain words.
 */
export default function TaxSystemStatus() {
  const [res, setRes] = useState<Status | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const check = async () => {
    setBusy(true); setErr(null);
    try { setRes(await taxNetApi.taxSystemStatus()); } catch (e) { setErr(extractErrorMessage(e)); }
    finally { setBusy(false); }
  };

  return (
    <div className="mb-6 rounded-2xl border border-slate-200 bg-white p-5">
      <div className="flex flex-wrap items-start gap-4">
        <div className="text-2xl">🔌</div>
        <div className="flex-1 min-w-[260px]">
          <p className="text-sm font-semibold text-slate-800">State Tax System connection</p>
          <p className="text-xs text-slate-600 mt-0.5">
            Checks that FINDATA can reach the State Tax System and sign in. It only reads their status and record counts; it registers and links nothing.
          </p>
        </div>
        <Button variant="secondary" onClick={check} loading={busy}>Check connection</Button>
      </div>

      {err && <p className="mt-3 text-xs text-rose-700">{err}</p>}

      {res && (
        <ul className="mt-3 space-y-1.5 text-xs text-slate-700">
          <li>
            {res.health?.ok ? '✅' : '❌'} <strong>Reachable:</strong>{' '}
            {res.health?.ok
              ? <>yes, the tax system says <em>{res.health.status}</em> ({res.health.environment}, {res.health.version})</>
              : <span className="text-rose-700">{res.health?.message}</span>}
          </li>
          <li>
            {!res.configured ? '⚪' : res.manifest?.ok ? '✅' : '❌'} <strong>Signed in:</strong>{' '}
            {!res.configured
              ? <span className="text-amber-700">not connected yet: the address and the client id and secret are not set on this server.</span>
              : res.manifest?.ok
                ? <>yes. <Count label="taxpayers" c={res.manifest.taxpayers} /><Count label="returns" c={res.manifest.returns} /><Count label="payments" c={res.manifest.payments} /></>
                : <span className="text-rose-700">{res.manifest?.message}</span>}
          </li>
          <li className="text-slate-400">Checked {new Date(res.checkedAt).toLocaleString()}{res.address ? ` · ${res.address}` : ''}</li>
        </ul>
      )}
    </div>
  );
}
