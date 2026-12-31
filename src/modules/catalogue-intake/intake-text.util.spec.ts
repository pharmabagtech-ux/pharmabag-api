import { expandShortForms, normalizedKey } from './intake-text.util';

describe('expandShortForms', () => {
  it.each([
    ['PARACETAMOL 500 TAB', 'PARACETAMOL 500 TABLET'],
    ['AMOXYCILLIN 250 CAP', 'AMOXYCILLIN 250 CAPSULE'],
    ['COUGH SYP', 'COUGH SYRUP'],
    ['CLOBETASOL OINT', 'CLOBETASOL OINTMENT'],
    ['Dolo 650 Tab', 'Dolo 650 Tablet'],
    ['ABC 10 INJ.', 'ABC 10 INJECTION.'],
  ])('%s -> %s', (input, out) => expect(expandShortForms(input)).toBe(out));

  it('never touches variant letters', () => {
    expect(expandShortForms('TELMA 40 H')).toBe('TELMA 40 H');
    expect(expandShortForms('METFORMIN 500 SR TAB')).toBe('METFORMIN 500 SR TABLET');
    expect(expandShortForms('ABC DS CR')).toBe('ABC DS CR');
  });

  it('collapses stray whitespace', () => {
    expect(expandShortForms('  DOLO   650  ')).toBe('DOLO 650');
  });
});

describe('normalizedKey', () => {
  it('ignores capitals, hyphens, spacing and short forms', () => {
    const k = normalizedKey('TELMA 40 TABLET');
    expect(normalizedKey('Telma-40 Tab')).toBe(k);
    expect(normalizedKey('telma  40  TAB')).toBe(k);
    expect(normalizedKey('TELMA40 TABLETS')).toBe(k);
  });

  it('keeps different strengths and variants apart', () => {
    expect(normalizedKey('TELMA 40')).not.toBe(normalizedKey('TELMA 40 H'));
    expect(normalizedKey('TELMA 40 TAB')).not.toBe(normalizedKey('TELMA 80 TAB'));
    expect(normalizedKey('DOLO 650 TAB')).not.toBe(normalizedKey('DOLO 650 SYP'));
  });

  it('keeps decimal strengths', () => {
    expect(normalizedKey('AMLOGARD 2.5 TAB')).not.toBe(normalizedKey('AMLOGARD 25 TAB'));
  });
});
