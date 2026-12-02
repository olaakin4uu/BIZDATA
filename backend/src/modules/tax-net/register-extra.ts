import { BadRequestException } from '@nestjs/common';
import type { TaxAppRegisterPayeInput, TaxAppRegisterTaxpayerInput } from '../tax-app/tax-app.client';

/**
 * What staff type on the Register form: the details the State Tax System requires and FINDATA does not hold (the Kano LGA
 * code above all), or has wrong. They are cleaned and checked here, then laid over the record's own details for that one
 * request. Anything unknown is ignored.
 */
export interface RegisterExtra {
  lgaCode?: number; gender?: 'M' | 'F'; city?: string; occupation?: string;
  phone?: string; address?: string; email?: string; dateOfBirth?: string;
  legalForm?: 'SOLE_PROPRIETOR' | 'PARTNERSHIP'; natureOfBusiness?: string;
  proprietors?: { firstName: string; middleName?: string; lastName: string; nin?: string }[];
  estimatedEmployees?: number;
}

const text = (v: unknown, max = 200): string | undefined => {
  const s = typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '';
  return s ? s.slice(0, max) : undefined;
};
const whole = (v: unknown, what: string): number | undefined => {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new BadRequestException(`${what} must be a whole number of 1 or more.`);
  return n;
};

export function cleanExtra(raw: unknown): RegisterExtra {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException('The registration details are not in a form FINDATA can read.');
  const r = raw as Record<string, unknown>;
  const out: RegisterExtra = {};

  const lga = whole(r.lgaCode, 'The LGA code'); if (lga !== undefined) out.lgaCode = lga;
  const emp = whole(r.estimatedEmployees, 'The estimated number of employees'); if (emp !== undefined) out.estimatedEmployees = emp;

  const gender = text(r.gender)?.toUpperCase();
  if (gender) { if (gender !== 'M' && gender !== 'F') throw new BadRequestException('Gender must be M or F.'); out.gender = gender; }

  const dob = text(r.dateOfBirth);
  if (dob) {
    const d = new Date(`${dob}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== dob) throw new BadRequestException('The date of birth must be a real date, written YYYY-MM-DD.');
    if (d.getTime() > Date.now()) throw new BadRequestException('The date of birth cannot be in the future.');
    out.dateOfBirth = dob;
  }

  const legalForm = text(r.legalForm)?.toUpperCase();
  if (legalForm) {
    if (legalForm !== 'SOLE_PROPRIETOR' && legalForm !== 'PARTNERSHIP') throw new BadRequestException('The legal form must be SOLE_PROPRIETOR or PARTNERSHIP.');
    out.legalForm = legalForm;
  }

  for (const k of ['city', 'occupation', 'phone', 'address', 'email', 'natureOfBusiness'] as const) {
    const v = text(r[k], k === 'address' ? 300 : 120); if (v) out[k] = v;
  }

  if (r.proprietors !== undefined && r.proprietors !== null) {
    if (!Array.isArray(r.proprietors) || r.proprietors.length > 20) throw new BadRequestException('The proprietors must be a list of up to 20 people.');
    out.proprietors = r.proprietors.map((p, i) => {
      const o = (p ?? {}) as Record<string, unknown>;
      const firstName = text(o.firstName, 80); const lastName = text(o.lastName, 80); const nin = text(o.nin, 11);
      if (!firstName || !lastName) throw new BadRequestException(`Proprietor ${i + 1} needs a first and a last name.`);
      if (nin && !/^\d{11}$/.test(nin)) throw new BadRequestException(`Proprietor ${i + 1}: a NIN is 11 digits.`);
      return { firstName, lastName, ...(text(o.middleName, 80) ? { middleName: text(o.middleName, 80) } : {}), ...(nin ? { nin } : {}) };
    });
  }
  return out;
}

/** The record's own details, with what staff typed laid over them. */
export function withExtra(input: TaxAppRegisterTaxpayerInput, x: RegisterExtra): TaxAppRegisterTaxpayerInput {
  return {
    ...input,
    ...(x.phone ? { phone: x.phone } : {}), ...(x.email ? { email: x.email } : {}), ...(x.address ? { address: x.address } : {}),
    ...(x.city ? { city: x.city } : {}), ...(x.occupation ? { occupation: x.occupation } : {}), ...(x.gender ? { gender: x.gender } : {}),
    ...(x.dateOfBirth ? { dateOfBirth: x.dateOfBirth } : {}), ...(x.lgaCode ? { lgaCode: x.lgaCode } : {}),
    ...(x.legalForm ? { legalForm: x.legalForm } : {}), ...(x.natureOfBusiness ? { businessType: x.natureOfBusiness } : {}),
    ...(x.proprietors?.length ? { proprietors: x.proprietors } : {}),
  };
}

export function withPayeExtra(input: TaxAppRegisterPayeInput, x: RegisterExtra): TaxAppRegisterPayeInput {
  return {
    ...input,
    ...(x.address ? { address: x.address } : {}), ...(x.phone ? { phone: x.phone } : {}), ...(x.email ? { email: x.email } : {}),
    ...(x.city ? { city: x.city } : {}), ...(x.lgaCode ? { lgaCode: x.lgaCode } : {}),
    ...(x.estimatedEmployees ? { estimatedEmployees: x.estimatedEmployees } : {}),
  };
}
