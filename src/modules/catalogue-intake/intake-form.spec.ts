import { formCandidates } from './intake-text.util';

describe('sub-category from the product name', () => {
  it('uses the last form word', () => {
    expect(formCandidates('Telma 40 Tablet')).toEqual(['Tablet']);
    expect(formCandidates('Moxi Eye Drops')).toEqual(['Eye Drops', 'Drops']);
    expect(formCandidates('Fresh Gel Toothpaste')).toEqual(['Toothpaste']);
    expect(formCandidates('Evion Softgel Capsule')).toEqual(['Softgel', 'Capsule']);
    expect(formCandidates('Powder for Injection')).toEqual(['Injection']);
  });

  it('returns nothing when the name states no form', () => {
    expect(formCandidates('1%')).toEqual([]);
  });
});
