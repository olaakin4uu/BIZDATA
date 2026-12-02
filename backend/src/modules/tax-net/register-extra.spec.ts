import { BadRequestException } from '@nestjs/common';
import { cleanExtra, withExtra, withPayeExtra } from './register-extra';
import type { TaxAppRegisterPayeInput, TaxAppRegisterTaxpayerInput } from '../tax-app/tax-app.client';

/** What staff type on the Register form is checked before it is laid over the record's own details. */
describe('register-extra', () => {
  describe('cleanExtra', () => {
    it('keeps what is given, trims it, and ignores what it does not know', () => {
      expect(cleanExtra({ lgaCode: '21', phone: ' 0803 ', gender: 'f', dateOfBirth: '1988-04-12', bogus: 'x', city: '' }))
        .toEqual({ lgaCode: 21, phone: '0803', gender: 'F', dateOfBirth: '1988-04-12' });
    });
    it('nothing, or null, is an empty set of details', () => {
      expect(cleanExtra(undefined)).toEqual({}); expect(cleanExtra(null)).toEqual({}); expect(cleanExtra({})).toEqual({});
    });
    it('refuses an LGA code or an employee count that is not a whole number of 1 or more', () => {
      expect(() => cleanExtra({ lgaCode: 'abc' })).toThrow(BadRequestException);
      expect(() => cleanExtra({ lgaCode: 21.5 })).toThrow(/whole number/);
      expect(() => cleanExtra({ lgaCode: 0 })).toThrow(/whole number/);
      expect(() => cleanExtra({ estimatedEmployees: -3 })).toThrow(/employees/);
      expect(cleanExtra({ estimatedEmployees: '40' }).estimatedEmployees).toBe(40);
    });
    it('refuses a gender, date of birth or legal form that the tax system would not accept', () => {
      expect(() => cleanExtra({ gender: 'X' })).toThrow(/M or F/);
      expect(() => cleanExtra({ dateOfBirth: '12/04/1988' })).toThrow(/YYYY-MM-DD/);
      expect(() => cleanExtra({ dateOfBirth: '1988-02-31' })).toThrow(/real date/);
      expect(() => cleanExtra({ dateOfBirth: '2999-01-01' })).toThrow(/future/);
      expect(() => cleanExtra({ legalForm: 'COMPANY' })).toThrow(/SOLE_PROPRIETOR or PARTNERSHIP/);
      expect(cleanExtra({ legalForm: 'partnership' }).legalForm).toBe('PARTNERSHIP');
    });
    it('checks the proprietors: names needed, a NIN is 11 digits', () => {
      expect(cleanExtra({ proprietors: [{ firstName: 'Amina', lastName: 'Yusuf', nin: '12345678901' }] }).proprietors)
        .toEqual([{ firstName: 'Amina', lastName: 'Yusuf', nin: '12345678901' }]);
      expect(() => cleanExtra({ proprietors: [{ firstName: 'Amina' }] })).toThrow(/first and a last name/);
      expect(() => cleanExtra({ proprietors: [{ firstName: 'A', lastName: 'B', nin: '123' }] })).toThrow(/11 digits/);
      expect(() => cleanExtra({ proprietors: 'nope' })).toThrow(BadRequestException);
    });
    it('is not fooled by a list or a string where an object belongs', () => {
      expect(() => cleanExtra([1, 2])).toThrow(BadRequestException);
      expect(() => cleanExtra('lgaCode=21')).toThrow(BadRequestException);
    });
  });

  describe('laid over the record', () => {
    const base: TaxAppRegisterTaxpayerInput = { registrationType: 'INDIVIDUAL', firstName: 'Amina', lastName: 'Yusuf', nin: '12345678901', phone: '0801', address: 'Old', sourceCaseId: 't1' };
    it('what staff typed wins; the rest of the record is kept', () => {
      const r = withExtra(base, { address: 'New', lgaCode: 21, dateOfBirth: '1988-04-12', natureOfBusiness: 'Retail' });
      expect(r).toMatchObject({ firstName: 'Amina', nin: '12345678901', phone: '0801', address: 'New', lgaCode: 21, dateOfBirth: '1988-04-12', businessType: 'Retail' });
    });
    it('an empty form changes nothing', () => {
      expect(withExtra(base, {})).toEqual(base);
    });
    it('PAYE: the address, LGA and employee count are laid over the company', () => {
      const co: TaxAppRegisterPayeInput = { businessName: 'X Ltd', rcNumber: 'RC1', tin: null, sourceCaseId: 'c1' };
      expect(withPayeExtra(co, { address: '4 Way', lgaCode: 21, estimatedEmployees: 40 })).toMatchObject({ businessName: 'X Ltd', address: '4 Way', lgaCode: 21, estimatedEmployees: 40 });
    });
  });
});
