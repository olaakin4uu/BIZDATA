'use client';
import { useEffect, useRef, useState } from 'react';
import { taxNetApi } from '@/lib/api/taxNet';
import { extractErrorMessage } from '@/lib/utils';
import { Modal } from '@/components/Modal';
import { Button } from '@/components/Button';

type Summary = { pit: number; paye: number; configured: boolean };
type ImportResult = Awaited<ReturnType<typeof taxNetApi.handoverImport>>;
type PushResult = Awaited<ReturnType<typeof taxNetApi.handoverPush>>;

/**
 * People FINDATA found earning money who are not in the State Tax System.
 * FINDATA never issues a TIN: this hands the list over (Excel, or straight to
 * the tax system's registration API) and loads back the numbers they issue.
 */
export default function HandoverPanel({ onChanged }: { onChanged: () => void }) {
  const [sum, setSum] = useState<Summary | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [pushOpen, setPushOpen] = useState(false);

  const load = () => { taxNetApi.handoverSummary().then(setSum).catch(() => setSum(null)); };
  useEffect(load, []);

  const download = async () => {
    setBusy('dl'); setMsg(null);
    try {
      const { blob, filename } = await taxNetApi.handoverExport('all');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a'); a.href = url; a.download = filename; a.click();
      URL.revokeObjectURL(url);
      setMsg('Downloaded. Send it to the State Tax System; they register the people and return it with the numbers filled in.');
    } catch (e) { setMsg(extractErrorMessage(e)); }
    finally { setBusy(null); }
  };

  if (!sum) return null;
  const total = sum.pit + sum.paye;

  return (
    <div className="mb-6 rounded-2xl border border-emerald-200 bg-emerald-50/50 p-5">
      <div className="flex flex-wrap items-start gap-4">
        <div className="text-2xl">🏛</div>
        <div className="flex-1 min-w-[260px]">
          <p className="text-sm font-semibold text-slate-800">Hand over to the State Tax System</p>
          <p className="text-xs text-slate-600 mt-0.5">
            FINDATA does not issue TINs or PAYE numbers — they come from the State Tax System.{' '}
            <strong>{sum.pit.toLocaleString()}</strong> individuals / business names (income tax) and{' '}
            <strong>{sum.paye.toLocaleString()}</strong> limited companies (staff PAYE) are waiting to be registered there.
            {!sum.configured && <span className="ml-1 text-amber-700">Direct send is off until the tax system is connected; use the Excel route.</span>}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={download} loading={busy === 'dl'} disabled={total === 0}>⬇ Download list (Excel)</Button>
          <Button variant="secondary" onClick={() => setImportOpen(true)}>⬆ Load returned numbers…</Button>
          <Button onClick={() => setPushOpen(true)} disabled={!sum.configured || total === 0}>📤 Send to tax system…</Button>
        </div>
      </div>
      {msg && <p className="mt-3 text-xs text-slate-700">{msg}</p>}
      {importOpen && <ImportModal onClose={() => setImportOpen(false)} onDone={(m) => { setMsg(m); setImportOpen(false); load(); onChanged(); }} />}
      {pushOpen && <PushModal sum={sum} onClose={() => setPushOpen(false)} onDone={(m) => { setMsg(m); setPushOpen(false); load(); onChanged(); }} />}
    </div>
  );
}

function ImportModal({ onClose, onDone }: { onClose: () => void; onDone: (m: string) => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [check, setCheck] = useState<ImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (dry: boolean) => {
    if (!file) return;
    setBusy(true); setError(null);
    try {
      const r = await taxNetApi.handoverImport(file, dry);
      if (dry) setCheck(r);
      else onDone(`Loaded ${r.tinsLinked} TIN(s) and ${r.payeSet} PAYE number(s) from the tax system${r.failed ? `; ${r.failed} row(s) refused` : ''}.`);
    } catch (e) { setError(extractErrorMessage(e)); }
    finally { setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} title="Load the numbers the tax system issued"
      footer={<div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        {!check && <Button onClick={() => run(true)} loading={busy} disabled={!file}>Check file</Button>}
        {check && check.tinsLinked + check.payeSet > 0 && <Button onClick={() => run(false)} loading={busy}>Load {check.tinsLinked + check.payeSet} number(s)</Button>}
      </div>}>
      <p className="-mt-1 mb-3 text-xs text-[var(--ink-3)]">
        Use the Excel you sent them, returned with the TIN / PAYE number columns filled in. Nothing is written until you confirm.
      </p>
      <input ref={ref} type="file" accept=".xlsx,.csv" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setCheck(null); }} className="text-sm" />
      {check && (
        <div className="mt-4 text-sm space-y-1">
          <p>{check.rows} rows: <strong>{check.tinsLinked}</strong> TIN(s), <strong>{check.payeSet}</strong> PAYE number(s) ready; {check.skipped} left blank; <strong className={check.failed ? 'text-rose-700' : ''}>{check.failed}</strong> refused.</p>
          {check.errors.length > 0 && (
            <ul className="text-xs text-rose-700 list-disc pl-5 max-h-40 overflow-auto">{check.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
          )}
        </div>
      )}
      {error && <p className="mt-3 text-xs text-rose-700">{error}</p>}
    </Modal>
  );
}

function PushModal({ sum, onClose, onDone }: { sum: Summary; onClose: () => void; onDone: (m: string) => void }) {
  const [kind, setKind] = useState<'all' | 'pit' | 'paye'>('all');
  const [limit, setLimit] = useState(500);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true); setError(null);
    try {
      const r: PushResult = await taxNetApi.handoverPush(kind, limit);
      const t = (x: PushResult['pit']) => `${x.linked} already registered (linked), ${x.registered} newly registered, ${x.pending} waiting for approval, ${x.failed} failed`;
      onDone(`Sent to the State Tax System. Income tax: ${t(r.pit)}. PAYE: ${t(r.paye)}.${r.firstError ? ` Stopped early: ${r.firstError}` : ''}`);
    } catch (e) { setError(extractErrorMessage(e)); setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} title="Send to the State Tax System"
      footer={<div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>Cancel</Button>
        <Button onClick={run} loading={busy}>Send now</Button>
      </div>}>
      <p className="-mt-1 mb-3 text-xs text-[var(--ink-3)]">
        FINDATA first asks the tax system who is already registered and links their real TIN. Only those it does not have are sent for registration.
        Anyone the tax system does not answer for is left alone. This writes to the State Tax System.
      </p>
      <div className="space-y-3 text-sm">
        <label className="block">What to send
          <select value={kind} onChange={(e) => setKind(e.target.value as 'all' | 'pit' | 'paye')} className="mt-1 block w-full border rounded-lg px-3 py-2">
            <option value="all">Both ({sum.pit.toLocaleString()} income tax + {sum.paye.toLocaleString()} PAYE)</option>
            <option value="pit">Income tax only — individuals and business names ({sum.pit.toLocaleString()})</option>
            <option value="paye">Staff PAYE only — limited companies ({sum.paye.toLocaleString()})</option>
          </select>
        </label>
        <label className="block">How many in this batch (highest earners first, up to 2,000)
          <input type="number" min={1} max={2000} value={limit} onChange={(e) => setLimit(Math.max(1, Math.min(2000, Number(e.target.value) || 1)))}
            className="mt-1 block w-full border rounded-lg px-3 py-2" />
        </label>
      </div>
      {error && <p className="mt-3 text-xs text-rose-700">{error}</p>}
    </Modal>
  );
}
