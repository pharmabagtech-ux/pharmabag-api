/**
 * Name clean-up and duplicate keys for the catalogue intake tool.
 *
 * Pure functions, no I/O, so the rules that decide "is this the same product?"
 * can be tested exhaustively.
 */

/**
 * Short forms found in supplier lists -> the full word. Deliberately limited to
 * forms that are unambiguous in a medicine name; "CR", "SR", "XR", "DS", "H",
 * "M" and the like are product variants and must never be touched.
 */
export const ABBREVIATIONS: Record<string, string> = {
  tab: 'TABLET',
  tabs: 'TABLET',
  tablets: 'TABLET',
  cap: 'CAPSULE',
  caps: 'CAPSULE',
  capsules: 'CAPSULE',
  syp: 'SYRUP',
  syr: 'SYRUP',
  oint: 'OINTMENT',
  inj: 'INJECTION',
  susp: 'SUSPENSION',
  crm: 'CREAM',
  pwd: 'POWDER',
  sach: 'SACHET',
  liq: 'LIQUID',
  soln: 'SOLUTION',
};

/** Matches case style: ALL CAPS stays caps, otherwise Capitalised. */
function applyCase(source: string, word: string): string {
  if (source === source.toUpperCase()) return word;
  return word.charAt(0) + word.slice(1).toLowerCase();
}

/**
 * Collapses whitespace and expands short forms ("PARACETAMOL 500 TAB" ->
 * "PARACETAMOL 500 TABLET"). Returns the name unchanged in every other way.
 */
export function expandShortForms(name: string): string {
  const cleaned = (name ?? '').replace(/\s+/g, ' ').trim();
  return cleaned
    .split(' ')
    .map((token) => {
      // Keep surrounding punctuation ("TAB." / "(TAB)") out of the lookup.
      const m = /^([^A-Za-z0-9]*)([A-Za-z0-9]+)([^A-Za-z0-9]*)$/.exec(token);
      if (!m) return token;
      const [, pre, core, post] = m;
      const full = ABBREVIATIONS[core.toLowerCase()];
      // Only a letters-only token can be an abbreviation; "500" never is.
      return full && /^[A-Za-z]+$/.test(core) ? `${pre}${applyCase(core, full)}${post}` : token;
    })
    .join(' ');
}

/**
 * The comparison key. Two names with the same key are the same product written
 * differently — capitals, hyphens, spacing and short forms are all ignored.
 * Digits and variant letters are KEPT, so "TELMA 40" and "TELMA 40 H" differ.
 */
export function normalizedKey(name: string): string {
  return expandShortForms(name)
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '') // drop spaces, hyphens, slashes, brackets
    .replace(/\.+$/g, '');
}

/** A seller name compared case/space-insensitively. */
export function sellerKey(seller: string | null | undefined): string {
  return (seller ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Blank-ish cell -> null. */
export function cell(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const s = String(value).replace(/\s+/g, ' ').trim();
  return s === '' ? null : s;
}

/**
 * Sub-category names a product name points to, most specific first, taken from
 * the LAST form word in it ("Gel Toothpaste" is a toothpaste). Rules only.
 */
const FORMS: [RegExp, string[]][] = (
  [
    ['eye drops?', ['Eye Drops', 'Drops']], ['ear drops?', ['Ear Drops', 'Drops']], ['drops?', ['Drops']],
    ['nasal spray', ['Nasal Spray', 'Spray']], ['spray', ['Spray']],
    ['soft ?gels?(?: capsules?)?', ['Softgel', 'Capsule']], ['capsules?', ['Capsule']], ['tablets?', ['Tablet']],
    ['dry syrup', ['Syrup']], ['syrup', ['Syrup']], ['suspension', ['Suspension']], ['injection', ['Injection']],
    ['cream', ['Cream']], ['ointment', ['Ointment']], ['gel', ['Gel']], ['lotion', ['Lotion']],
    ['powder', ['Powder']], ['soap', ['Soap']], ['shampoo', ['Shampoo']], ['inhaler', ['Inhaler']],
    ['solution', ['Solution']], ['lozenges?', ['Lozenges']], ['mouth ?wash', ['Mouthwash']],
    ['(?:face ?)?wash', ['Wash']], ['tooth ?paste', ['Toothpaste']], ['paste', ['Paste']], ['oil', ['Oil']],
    ['balm', ['Balm']], ['serum', ['Serum']], ['foam', ['Foam']], ['patch', ['Patch']],
    ['suppositor(?:y|ies)', ['Suppository']], ['liniment', ['Liniment']], ['vial', ['Vials']],
  ] as [string, string[]][]
).map(([p, n]) => [new RegExp(`\\b(?:${p})\\b`, 'gi'), n]);

export function formCandidates(name: string): string[] {
  let best: { end: number; length: number; names: string[] } | null = null;
  for (const [re, names] of FORMS) {
    for (const m of (name ?? '').matchAll(re)) {
      const end = (m.index ?? 0) + m[0].length;
      if (!best || end > best.end || (end === best.end && m[0].length > best.length)) {
        best = { end, length: m[0].length, names };
      }
    }
  }
  return best?.names ?? [];
}
