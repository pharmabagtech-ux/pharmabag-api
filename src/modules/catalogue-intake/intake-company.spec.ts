import { companyFor } from './intake-company.util';

describe('company from the reference list', () => {
  it('matches the exact product, ignoring capitals and short forms', () => {
    expect(companyFor('Augmentin 625 Duo Tablet')).toBe('Glaxo SmithKline Pharmaceuticals Ltd');
    expect(companyFor('AUGMENTIN 625 DUO TAB')).toBe('Glaxo SmithKline Pharmaceuticals Ltd');
  });

  it('returns nothing rather than guess', () => {
    expect(companyFor('Not A Real Product 999 Tablet')).toBeNull();
    expect(companyFor('')).toBeNull();
  });
});
