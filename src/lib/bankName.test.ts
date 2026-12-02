import { bankDisplayName } from './bankName';

describe('bankDisplayName', () => {
  it.each([
    ['hapoalim', 'Hapoalim'],
    ['discount', 'Discount'],
    ['otsarHahayal', 'Otsar Hahayal'],
    ['visaCal', 'Visa Cal'],
    ['beinleumi', 'Beinleumi'],
    ['some_bank-id', 'Some Bank Id'],
    ['onezero', 'OneZero'],
  ])('formats %s as %s', (id, name) => {
    expect(bankDisplayName(id)).toBe(name);
  });

  it('falls back when the importer did not name the bank', () => {
    expect(bankDisplayName('')).toBe('this bank');
    expect(bankDisplayName('   ')).toBe('this bank');
    expect(bankDisplayName('___')).toBe('this bank');
    expect(bankDisplayName('---')).toBe('this bank');
  });
});
