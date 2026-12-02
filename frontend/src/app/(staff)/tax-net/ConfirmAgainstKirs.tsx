'use client';
import { useCallback, useEffect, useState } from 'react';
import { taxNetApi, type TaxNetRow } from '@/lib/api/taxNet';
import { extractErrorMessage } from '@/lib/utils';
import { Button } from '@/components/Button';

type Status = Awaited<ReturnType<typeof taxNetApi.kirsConfirmStatus>>;

/** What each finding means, in plain words. Order is the order they are listed on the card. */
const MEANING: { key: string; label: string; tone: string; help: string }[] = [
  { key: 'CONFIRMED', label: 'Confirmed by KIRS', tone: 'text-emerald-700', help: 'the tax system holds this TIN' },
  { key: 'CONFIRMED_FEDERAL', label: 'Confirmed (federal TIN)', tone: 'text-emerald-700', help: "FINDATA's number is the federal TIN KIRS holds for this taxpayer; KIRS's own TIN can be linked" },
  { key: 'TIN_HOLDS_NIN', label: 'A NIN saved as the TIN', tone: 'text-sky-700', help: "the number saved as a TIN is really this person's NIN; KIRS's TIN can be linked" },
  { key: 'TIN_SUPERSEDED', label: 'Earlier TIN', tone: 'text-amber-700', help: 'this is an earlier TIN of the taxpayer; KIRS now holds a newer one' },
  { key: 'TIN_NOT_IN_KIRS', label: 'Number not found in KIRS', tone: 'text-rose-700', help: "FINDATA holds a number that is none of KIRS's TINs, federal TINs, earlier TINs or NINs: check the source" },
  { key: 'TIN_MISMATCH', label: 'Different TIN or NIN', tone: 'text-rose-700', help: 'the tax system holds another TIN for the same person, or this TIN under another NIN' },
  { key: 'TIN_DELETED_IN_KIRS', label: 'Deleted in KIRS', tone: 'text-amber-700', help: 'the tax system has marked this TIN deleted' },
  { key: 'NIN_MATCH', label: 'In KIRS, TIN can be linked', tone: 'text-sky-700', help: 'no TIN here, but the tax system has this NIN: press Register to link its TIN' },
  { key: 'RC_MATCH', label: 'Company in KIRS, TIN can be linked', tone: 'text-sky-700', help: 'the same for a company, by RC number' },
  { key: 'NOT_FOUND', label: 'Not in KIRS', tone: 'text-slate-700', help: 'no TIN here, and the tax system has neither the NIN nor the RC number: not in the tax net' },
];

const SHORT: Record<string, { text: string; cls: string }> = {
  CONFIRMED: { text: 'KIRS ✓', cls: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  CONFIRMED_FEDERAL: { text: 'KIRS ✓ (federal TIN)', cls: 'bg-emerald-50 text-emerald-700 ring-emerald-200' },
  TIN_HOLDS_NIN: { text: 'NIN saved as TIN', cls: 'bg-sky-50 text-sky-700 ring-sky-200' },
  TIN_SUPERSEDED: { text: 'Earlier TIN', cls: 'bg-amber-50 text-amber-700 ring-amber-200' },
  TIN_NOT_IN_KIRS: { text: 'Not found in KIRS', cls: 'bg-rose-50 text-rose-700 ring-rose-200' },
  TIN_MISMATCH: { text: 'KIRS: different TIN', cls: 'bg-rose-50 text-rose-700 ring-rose-200' },
  TIN_DELETED_IN_KIRS: { text: 'Deleted in KIRS', cls: 'bg-amber-50 text-amber-700 ring-amber-200' },
  NIN_MATCH: { text: 'In KIRS: link TIN', cls: 'bg-sky-50 text-sky-700 ring-sky-200' },
  RC_MATCH: { text: 'In KIRS: link TIN', cls: 'bg-sky-50 text-sky-700 ring-sky-200' },
  NOT_FOUND: { text: 'Not in KIRS', cls: 'bg-slate-100 text-slate-600 ring-slate-200' },
};

/** A small badge under a row's tax-net status; nothing at all until a confirmation run has been done. */
export function KirsBadge({ kirs }: { kirs: TaxNetRow['kirs'] }) {
  if (!kirs) return null;
  const s = SHORT[kirs.result]; if (!s) return null;
  return (
    <span title={`${MEANING.find((m) => m.key === kirs.result)?.help ?? ''}${kirs.status ? ` (status in KIRS: ${kirs.status})` : ''}. Checked ${new Date(kirs.checkedAt).toLocaleDateString()}`}
      className={`ml-1.5 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium ring-1 ${s.cls}`}>{s.text}</span>
  );
}

/**
 * Reads the State Tax System's whole registry and records, for each taxpayer FINDATA holds, whether it confirms them.
 * It only reads: nothing is changed in the tax system, and no TIN in FINDATA is changed.
 */
export default function ConfirmAgainstKirs() {
  const [st, setSt] = useState<Status | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => { taxNetApi.kirsConfirmStatus().then(setSt).catch(() => setSt(null)); }, []);
  useEffect(load, [load]);
  const running = st?.run?.status === 'RUNNING';
  useEffect(() => {
    if (!running) return;
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [running, load]);

  const start = async () => {
    setBusy(true); setMsg(null);
    try { await taxNetApi.kirsConfirmStart(); load(); } catch (e) { setMsg(extractErrorMessage(e)); }
    finally { setBusy(false); }
  };

  if (!st) return null;
  const run = st.run;
  const pct = run?.expectedRecords ? Math.min(100, Math.round((run.recordsRead / run.expectedRecords) * 100)) : 0;
  const total = Object.values(st.counts).reduce((a, b) => a + b, 0);

  return (
    <div className="mb-6 rounded-2xl border border-slate-200 bg-white p-5">
      <div className="flex flex-wrap items-start gap-4">
        <div className="text-2xl">🧾</div>
        <div className="flex-1 min-w-[260px]">
          <p className="text-sm font-semibold text-slate-800">Confirm against the State Tax System</p>
          <p className="text-xs text-slate-600 mt-0.5">
            "Captured" only means FINDATA holds a TIN that a bank or insurer reported. This reads the tax system's registry and records, for every taxpayer, whether it confirms the TIN.
            It only reads: nothing is changed there, and no TIN in FINDATA is changed. It can take several minutes.
          </p>
        </div>
        <Button variant="secondary" onClick={start} loading={busy || running} disabled={!st.configured || running}>
          {running ? 'Reading…' : total ? 'Run again' : 'Confirm all'}
        </Button>
      </div>

      {!st.configured && <p className="mt-3 text-xs text-amber-700">The State Tax System is not connected yet.</p>}
      {msg && <p className="mt-3 text-xs text-rose-700">{msg}</p>}

      {run && running && (
        <div className="mt-3">
          <div className="h-2 rounded-full bg-slate-100 overflow-hidden"><div className="h-full bg-sky-500 transition-all" style={{ width: `${pct}%` }} /></div>
          <p className="mt-1 text-xs text-slate-500">Read {run.recordsRead.toLocaleString()} of {run.expectedRecords?.toLocaleString() ?? '…'} records ({run.pagesRead.toLocaleString()} pages)</p>
        </div>
      )}
      {run && !running && run.status !== 'COMPLETE' && (
        <p className="mt-3 text-xs text-rose-700">The last run {run.status === 'INCOMPLETE' ? 'did not read the whole registry' : run.status === 'INTERRUPTED' ? 'was interrupted' : 'failed'}, so nothing was recorded. {run.error}</p>
      )}
      {total > 0 && (
        <div className="mt-3 grid gap-1.5 text-xs sm:grid-cols-2">
          {MEANING.filter((m) => st.counts[m.key]).map((m) => (
            <p key={m.key} className="text-slate-600" title={m.help}>
              <strong className={m.tone}>{st.counts[m.key].toLocaleString()}</strong> {m.label} <span className="text-slate-400">— {m.help}</span>
            </p>
          ))}
          {st.checkedAt && <p className="text-slate-400 sm:col-span-2">Last confirmed {new Date(st.checkedAt).toLocaleString()}</p>}
        </div>
      )}
    </div>
  );
}
