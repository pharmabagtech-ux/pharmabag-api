import { IntakeProcessorService } from './intake-processor.service';
import { IntakeAiService } from './intake-ai.service';
import { normalizedKey } from './intake-text.util';

type Row = any;

/** Just enough of Prisma for detectDuplicates, over plain arrays. */
function fakePrisma(rows: Row[], live: { id: string; name: string; sku: string | null }[]) {
  return {
    masterProduct: {
      findMany: async ({ cursor, take }: any) => {
        const start = cursor ? live.findIndex((p) => p.id === cursor.id) + 1 : 0;
        return live.slice(start, start + take);
      },
    },
    category: { findMany: async () => [{ name: 'Ethical' }] },
    subCategory: { findMany: async () => [{ name: 'Tablet' }] },
    intakeRow: {
      findMany: async ({ where, take }: any) =>
        rows
          .filter((r) => r.rowNumber > where.rowNumber.gt && where.status.in.includes(r.status))
          .sort((a, b) => a.rowNumber - b.rowNumber)
          .slice(0, take),
      update: async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id)!, data),
    },
  } as any;
}

const mk = (n: number, name: string, seller: string, extra: Partial<Row> = {}): Row => ({
  id: `r${n}`, rowNumber: n, seller, sku: `SKU${n}`, normalizedKey: normalizedKey(name),
  status: 'READY', reasons: [], company: 'Co', category1: 'Ethical', category2: 'Tablet',
  composition: 'x', dupDecision: null, aiStatus: 'DONE', ...extra,
});

async function run(rows: Row[], live: any[] = []) {
  const svc = new IntakeProcessorService(fakePrisma(rows, live), {} as IntakeAiService, {} as any);
  await svc.detectDuplicates('b');
  return Object.fromEntries(rows.map((r) => [r.id, r]));
}

describe('duplicate detection', () => {
  it('flags the same product, same seller, ignoring capitals/hyphens/spacing/short forms', async () => {
    const r = await run([
      mk(1, 'TELMA 40 TABLET', 'Acme'),
      mk(2, 'Telma-40 Tab', 'Acme'),
    ]);
    expect(r.r1.dupType).toBe('NONE');
    expect(r.r1.status).toBe('READY');
    expect(r.r2.dupType).toBe('IN_BATCH');
    expect(r.r2.dupOfRowNumber).toBe(1);
    expect(r.r2.status).toBe('NEEDS_REVIEW');
  });

  it('never treats different strengths or variants as duplicates', async () => {
    const r = await run([
      mk(1, 'TELMA 40', 'Acme'),
      mk(2, 'TELMA 40 H', 'Acme'),
      mk(3, 'TELMA 80', 'Acme'),
    ]);
    expect([r.r1.dupType, r.r2.dupType, r.r3.dupType]).toEqual(['NONE', 'NONE', 'NONE']);
    expect(r.r2.status).toBe('READY');
  });

  it('does not block the same item from a different seller', async () => {
    const r = await run([mk(1, 'DOLO 650 TAB', 'Acme'), mk(2, 'Dolo 650 Tablet', 'Beta')]);
    expect(r.r2.dupType).toBe('OTHER_SELLER');
    expect(r.r2.status).toBe('READY'); // informational only
  });

  it('flags a match against the live catalogue by name and by SKU', async () => {
    const live = [{ id: 'p1', name: 'AMLOGARD 5MG TABLET', sku: 'PB301' }];
    const r = await run(
      [mk(1, 'Amlogard 5mg Tab', 'Acme'), mk(2, 'Totally New', 'Acme', { sku: 'pb301' })],
      live,
    );
    expect(r.r1.dupType).toBe('EXISTING');
    expect(r.r1.dupOfProductId).toBe('p1');
    expect(r.r2.dupType).toBe('EXISTING');
    expect(r.r1.status).toBe('NEEDS_REVIEW');
  });

  it('respects an admin decision of "not a duplicate"', async () => {
    const r = await run([
      mk(1, 'TELMA 40', 'Acme'),
      mk(2, 'telma 40', 'Acme', { dupDecision: 'NOT_DUPLICATE' }),
    ]);
    expect(r.r2.dupType).toBe('IN_BATCH');
    expect(r.r2.status).toBe('READY');
  });

  it('sends unsure, incomplete or unknown-category rows to review and never deletes anything', async () => {
    const rows = [
      mk(1, 'A', 's', { reasons: ['AI_UNSURE'], company: null, composition: null }),
      mk(2, 'B', 's', { category1: 'Nonsense' }),
      mk(3, 'C', 's'),
    ];
    const r = await run(rows);
    expect(r.r1.status).toBe('NEEDS_REVIEW');
    expect(r.r1.reasons).toEqual(expect.arrayContaining(['AI_UNSURE', 'MISSING_FIELDS']));
    expect(r.r2.reasons).toContain('UNKNOWN_CATEGORY');
    expect(r.r3.status).toBe('READY');
    expect(rows).toHaveLength(3);
  });
});

describe('AI reply parsing', () => {
  const ai = new IntakeAiService({ get: () => undefined } as any);
  it('treats anything unparseable or not-confident as unsure, with no guessed fields', () => {
    expect(ai.parse('sorry', 'X').confident).toBe(false);
    const r = ai.parse('{"confident": false, "composition": "Guess 40mg", "correctedName": "Y"}', 'X');
    expect(r.confident).toBe(false);
    expect(r.composition).toBeNull();
  });
  it('accepts a confident answer (even inside a code fence)', () => {
    const r = ai.parse('```json\n{"confident":true,"correctedName":"TELMA 40 TABLET","company":"Glenmark","composition":"Telmisartan 40mg"}\n```', 'telma 40 tab');
    expect(r.confident).toBe(true);
    expect(r.composition).toBe('Telmisartan 40mg');
  });
});
