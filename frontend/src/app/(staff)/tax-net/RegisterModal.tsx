'use client';
import { useEffect, useMemo, useState } from 'react';
import { taxNetApi, type TaxNetRow } from '@/lib/api/taxNet';
import { extractErrorMessage } from '@/lib/utils';
import { Modal } from '@/components/Modal';
import { Button } from '@/components/Button';
import { Input, Select } from '@/components/Field';

type Preview = Awaited<ReturnType<typeof taxNetApi.registerPreview>>;
type Lga = { code: string; name: string };

/**
 * Register with the State Tax System. It asks for exactly what the tax system REQUIRES and FINDATA does not hold (the
 * Kano LGA code above all), then shows what will be sent before anything is. A registration is a request: a KIRS officer
 * must approve it before a TIN exists. These are the live credentials, so every request lands in their real queue.
 */
export default function RegisterModal({ row, onClose, onDone }: { row: TaxNetRow; onClose: () => void; onDone: (message: string) => void }) {
  const [pv, setPv] = useState<Preview | null>(null);
  const [lgas, setLgas] = useState<Lga[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [step, setStep] = useState<'form' | 'confirm'>('form');
  const [busy, setBusy] = useState(false);
  const [f, setF] = useState<Record<string, string>>({});
  const set = (k: string, v: string) => setF((cur) => ({ ...cur, [k]: v }));

  useEffect(() => {
    Promise.all([taxNetApi.registerPreview(row.id), taxNetApi.kirsLgas().catch(() => [] as Lga[])])
      .then(([p, l]) => {
        setPv(p); setLgas(l);
        setF({
          phone: p.known.phone ?? '', address: p.known.address ?? '', email: p.known.email ?? '', dateOfBirth: p.known.dateOfBirth ?? '',
          natureOfBusiness: p.known.businessType ?? '',
        });
      })
      .catch((e) => setErr(extractErrorMessage(e)));
  }, [row.id]);

  const kind = pv?.kind;
  // what each kind of request needs from this form (the tax system's required fields that FINDATA does not hold)
  const required = useMemo(() => {
    if (kind === 'PAYE') return ['address', 'lgaCode', 'estimatedEmployees'];
    if (kind === 'PIT_BUSINESS_NAME') return ['phone', 'address', 'lgaCode', 'legalForm', 'natureOfBusiness', 'pFirst', 'pLast'];
    return ['phone', 'address', 'dateOfBirth', 'lgaCode'];
  }, [kind]);
  const onForm = new Set(['phone', 'address', 'dateOfBirth', 'lgaCode', 'legalForm', 'natureOfBusiness', 'proprietors', 'estimatedEmployees']);
  // things only the FINDATA record can supply: if they are missing, no form can fix it
  const blocking = (pv?.missing ?? []).filter((m) => !onForm.has(m.replace(/ \(.*/, '')));
  const lack = required.filter((k) => !(f[k] ?? '').trim());
  const lgaName = lgas.find((l) => l.code === f.lgaCode)?.name;

  const extra = () => {
    const x: Record<string, unknown> = {};
    for (const k of ['phone', 'address', 'email', 'dateOfBirth', 'gender', 'city', 'occupation', 'legalForm', 'natureOfBusiness']) if ((f[k] ?? '').trim()) x[k] = f[k].trim();
    if ((f.lgaCode ?? '').trim()) x.lgaCode = Number(f.lgaCode);
    if ((f.estimatedEmployees ?? '').trim()) x.estimatedEmployees = Number(f.estimatedEmployees);
    if (kind === 'PIT_BUSINESS_NAME' && f.pFirst && f.pLast) x.proprietors = [{ firstName: f.pFirst.trim(), lastName: f.pLast.trim(), ...(f.pNin?.trim() ? { nin: f.pNin.trim() } : {}) }];
    return x;
  };

  const send = async () => {
    setBusy(true); setErr(null);
    const pending = `${row.name}: the request was sent to the State Tax System. A KIRS officer must approve it before a TIN exists.`;
    try {
      if (kind === 'PAYE') {
        const r = await taxNetApi.registerPaye(row.id, extra());
        onDone(r.pending ? pending : `${row.name} is registered for PAYE with the State Tax System: ${r.payeRegNumber}`);
      } else {
        const r = await taxNetApi.register(row.id, undefined, extra());
        onDone(r.outcome === 'PENDING_APPROVAL' ? pending
          : r.outcome === 'LINKED' ? `${row.name} is already in the State Tax System: linked to TIN ${r.tin}`
          : `${row.name} registered with the State Tax System: TIN ${r.tin}`);
      }
    } catch (e) { setErr(extractErrorMessage(e)); setStep('form'); }
    finally { setBusy(false); }
  };

  const title = kind === 'PAYE' ? 'Register for PAYE with the State Tax System' : 'Register with the State Tax System';
  const Req = (k: string) => required.includes(k);

  return (
    <Modal open onClose={onClose} title={title} size="lg" dismissOnBackdrop={false}
      footer={step === 'confirm' ? (
        <>
          <Button variant="secondary" onClick={() => setStep('form')} disabled={busy}>Back</Button>
          <Button onClick={send} loading={busy}>Send request to the State Tax System</Button>
        </>
      ) : (
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={() => { setErr(null); setStep('confirm'); }} disabled={!pv || pv.alreadyHasTin || blocking.length > 0 || lack.length > 0 || !pv.configured}>Review…</Button>
        </>
      )}>
      {!pv && !err && <p className="text-sm text-slate-500">Loading…</p>}
      {err && <p className="mb-3 rounded-lg bg-rose-50 p-3 text-xs text-rose-700">{err}</p>}

      {pv && pv.alreadyHasTin && <p className="text-sm text-slate-700">{pv.name} already has a TIN, so there is nothing to register.</p>}
      {pv && !pv.configured && <p className="mb-3 text-xs text-amber-700">The State Tax System is not connected on this server.</p>}
      {pv && blocking.length > 0 && (
        <p className="mb-3 rounded-lg bg-amber-50 p-3 text-xs text-amber-800">
          The FINDATA record for {pv.name} lacks <strong>{blocking.join(', ')}</strong>, which this form cannot supply. Resolve the identity first.
        </p>
      )}

      {pv && !pv.alreadyHasTin && step === 'form' && (
        <div className="space-y-3">
          <p className="text-xs text-slate-600">
            <strong>{pv.name}</strong>. FINDATA first asks the State Tax System whether they are already registered, and links the TIN if so. If not, this sends a registration
            request. Fill in what the tax system requires (marked *).
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {lgas.length > 0
              ? <Select label="LGA" required value={f.lgaCode ?? ''} onChange={(e) => set('lgaCode', e.target.value)}>
                  <option value="">Choose…</option>
                  {lgas.map((l) => <option key={l.code} value={l.code}>{l.name} ({l.code})</option>)}
                </Select>
              : <Input label="LGA code" required inputMode="numeric" value={f.lgaCode ?? ''} onChange={(e) => set('lgaCode', e.target.value.replace(/\D/g, ''))}
                  hint="The Kano LGA code. A list to choose from appears once 'Confirm all' has run." />}
            {kind === 'PAYE' && <Input label="Estimated employees" required inputMode="numeric" value={f.estimatedEmployees ?? ''} onChange={(e) => set('estimatedEmployees', e.target.value.replace(/\D/g, ''))} />}
            <Input label="Address" required={Req('address')} value={f.address ?? ''} onChange={(e) => set('address', e.target.value)} wrapperClassName="sm:col-span-2" />
            <Input label="Phone" required={Req('phone')} value={f.phone ?? ''} onChange={(e) => set('phone', e.target.value)} />
            <Input label="Email" value={f.email ?? ''} onChange={(e) => set('email', e.target.value)} />
            {kind === 'PIT_INDIVIDUAL' && (
              <>
                <Input label="Date of birth" required type="date" value={f.dateOfBirth ?? ''} onChange={(e) => set('dateOfBirth', e.target.value)} />
                <Select label="Gender" value={f.gender ?? ''} onChange={(e) => set('gender', e.target.value)}>
                  <option value="">Not stated</option><option value="M">Male</option><option value="F">Female</option>
                </Select>
                <Input label="Occupation" value={f.occupation ?? ''} onChange={(e) => set('occupation', e.target.value)} />
              </>
            )}
            {kind === 'PIT_BUSINESS_NAME' && (
              <>
                <Select label="Legal form" required value={f.legalForm ?? ''} onChange={(e) => set('legalForm', e.target.value)}>
                  <option value="">Choose…</option><option value="SOLE_PROPRIETOR">Sole proprietor</option><option value="PARTNERSHIP">Partnership</option>
                </Select>
                <Input label="Nature of business" required value={f.natureOfBusiness ?? ''} onChange={(e) => set('natureOfBusiness', e.target.value)} />
                <Input label="Proprietor first name" required value={f.pFirst ?? ''} onChange={(e) => set('pFirst', e.target.value)} />
                <Input label="Proprietor last name" required value={f.pLast ?? ''} onChange={(e) => set('pLast', e.target.value)} />
                <Input label="Proprietor NIN" inputMode="numeric" maxLength={11} value={f.pNin ?? ''} onChange={(e) => set('pNin', e.target.value.replace(/\D/g, ''))} />
              </>
            )}
            <Input label="City" value={f.city ?? ''} onChange={(e) => set('city', e.target.value)} />
          </div>
          {lack.length > 0 && <p className="text-xs text-slate-500">Still needed: {lack.map((k) => ({ lgaCode: 'LGA', pFirst: 'proprietor first name', pLast: 'proprietor last name', natureOfBusiness: 'nature of business', legalForm: 'legal form', estimatedEmployees: 'estimated employees', dateOfBirth: 'date of birth' } as Record<string, string>)[k] ?? k).join(', ')}.</p>}
        </div>
      )}

      {pv && step === 'confirm' && (
        <div className="space-y-3 text-sm">
          <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-900">
            <strong>This goes to the live State Tax System.</strong> If {pv.name} is not already registered there, a registration request is added to the queue a KIRS officer works through.
            There is no TIN until they approve it.
          </p>
          <dl className="grid grid-cols-[9rem_1fr] gap-x-3 gap-y-1 text-xs">
            <dt className="text-slate-500">Taxpayer</dt><dd>{pv.name} ({kind === 'PAYE' ? 'company, staff PAYE' : kind === 'PIT_BUSINESS_NAME' ? 'business name, income tax' : 'individual, income tax'})</dd>
            <dt className="text-slate-500">LGA</dt><dd>{lgaName ? `${lgaName} (${f.lgaCode})` : f.lgaCode}</dd>
            <dt className="text-slate-500">Address</dt><dd>{f.address}</dd>
            {f.phone && <><dt className="text-slate-500">Phone</dt><dd>{f.phone}</dd></>}
            {kind === 'PIT_INDIVIDUAL' && <><dt className="text-slate-500">Date of birth</dt><dd>{f.dateOfBirth}</dd></>}
            {kind === 'PAYE' && <><dt className="text-slate-500">Estimated employees</dt><dd>{f.estimatedEmployees}</dd></>}
            {kind === 'PIT_BUSINESS_NAME' && <><dt className="text-slate-500">Legal form</dt><dd>{f.legalForm}</dd><dt className="text-slate-500">Proprietor</dt><dd>{f.pFirst} {f.pLast}</dd></>}
          </dl>
          <p className="text-xs text-slate-500">The NIN or RC number comes from FINDATA's record and is sent with it. The BVN is never sent.</p>
        </div>
      )}
    </Modal>
  );
}
