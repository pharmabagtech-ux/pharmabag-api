/**
 * What the AI can be asked to write for each product. The admin ticks these
 * before uploading; unticked ones are never requested, so nothing is spent on
 * them and nothing is filled in.
 */
export interface GenerateOption {
  key: string;
  label: string;
  hint: string;
  /** Medical wording: always shown to the reviewer with a warning. */
  medical?: boolean;
}

export const GENERATE_OPTIONS: GenerateOption[] = [
  { key: 'spelling', label: 'Fix spelling / complete the name', hint: 'e.g. TELMA 40 TAB -> Telma 40 Tablet' },
  { key: 'company', label: 'Company', hint: 'Medicine list first (free), else web search on your AI key (paid, about $11 per 1,000)' },
  { key: 'categories', label: 'Categories 1, 2 and 3', hint: 'Type, form and class' },
  { key: 'composition', label: 'Chemical composition', hint: 'Active ingredients with strengths', medical: true },
  { key: 'description', label: 'Description', hint: 'One or two sentences' },
  { key: 'pageIntro', label: 'About this product (intro)', hint: 'Intro paragraph on the product page' },
  { key: 'faq', label: 'FAQs', hint: 'Question and answer pairs', medical: true },
  { key: 'directionsForUse', label: 'Directions for use', hint: 'General guidance, never a dose', medical: true },
  { key: 'safetyAdvice', label: 'Safety advice', hint: 'Precautions and warnings', medical: true },
  { key: 'sideEffects', label: 'Side effects', hint: 'Commonly reported effects', medical: true },
  { key: 'therapeuticClass', label: 'Therapeutic class', hint: 'e.g. Antihypertensive' },
  { key: 'packSize', label: 'Pack size', hint: 'Only if known, e.g. 15 tablets' },
  { key: 'storageAndHandling', label: 'Storage and handling', hint: 'e.g. Store below 25C, away from light' },
  { key: 'seo', label: 'SEO title and description', hint: 'Search result title and snippet' },
];

export const ALL_GENERATE_KEYS = GENERATE_OPTIONS.map((o) => o.key);

/**
 * Turn whatever the browser sent into a clean list of known keys.
 * Missing/invalid input means "everything"; an explicit empty list means
 * "nothing" (rules-only cleaning, no AI call).
 */
/** Stored beside the ticked fields when "Check duplicates" was unticked for an upload. */
export const NO_WEBSITE_CHECK = 'noWebsiteCheck';

export function parseGenerate(input: unknown): string[] {
  if (input === undefined || input === null || input === '') return [...ALL_GENERATE_KEYS];
  let v: unknown = input;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return [...ALL_GENERATE_KEYS];
    }
  }
  if (!Array.isArray(v)) return [...ALL_GENERATE_KEYS];
  return ALL_GENERATE_KEYS.filter((k) => (v as unknown[]).includes(k));
}

/** The stored JSON column as it is, markers included. */
export function parseTicks(stored: unknown): string[] {
  return Array.isArray(stored) ? (stored as string[]) : [];
}

/** Batch kind: draft descriptions for products already on the website (read-only; nothing is published from it). */
export const DESCRIPTIONS_KIND = 'CATALOGUE_DESCRIPTIONS';
