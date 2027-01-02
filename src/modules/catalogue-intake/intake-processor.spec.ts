import { IntakeProcessorService } from './intake-processor.service';
import { IntakeAiService } from './intake-ai.service';
import { normalizedKey } from './intake-text.util';

type Row = any;
let generateSetting: unknown = null; // null = everything ticked

/** Just enough of Prisma for detectDuplicates, over plain arrays. */
function fakePrisma(rows: Row[], live: { id: string; name: string; sku: string | null }[]) {
  return {
    masterProduct: {
      findMany: async ({ cursor, take }: any) => {
        const start = cursor ? live.findIndex((p) => p.id === cursor.id) + 1 : 0;
        return live.slice(start, start + take);
      },
    },
    intakeBatch: { findUnique: async () => ({ generate: generateSetting }) },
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

describe('only the ticked fields count', () => {
  afterEach(() => { generateSetting = null; });

  it('does not flag a field the admin chose not to generate as missing', async () => {
    generateSetting = ['spelling', 'description'];
    const r = await run([mk(1, 'DOLO 650', 'Acme', { company: null, composition: null })]);
    expect(r.r1.reasons).not.toContain('MISSING_FIELDS');
    expect(r.r1.status).toBe('READY');
  });
  it('still flags it when it was ticked', async () => {
    generateSetting = ['company'];
    const r = await run([mk(1, 'DOLO 650', 'Acme', { company: null })]);
    expect(r.r1.reasons).toContain('MISSING_FIELDS');
  });
});

describe('what the AI is allowed to fill', () => {
  const aiResult = {
    correctedName: 'Telma 40 Tablet', confident: true, company: 'Glenmark', category1: 'Ethical', category2: 'Tablet',
    category3: 'Antihypertensive', composition: 'Telmisartan 40mg', description: 'AI desc', pageIntro: 'Intro',
    faq: [{ question: 'Q', answer: 'A' }], directionsForUse: 'Use as directed', safetyAdvice: 'Careful',
    sideEffects: 'Dizziness', therapeuticClass: 'Antihypertensive', packSize: '10 tablets',
    storageAndHandling: 'Cool place', metaTitle: 'T', metaDescription: 'D',
  };
  const run1 = async (row: any, want: string[], ai = aiResult) => {
    const rows = [row];
    const svc: any = new IntakeProcessorService(
      { intakeRow: { update: async ({ data }: any) => Object.assign(row, data) } } as any,
      {
        enrich: jest.fn(async () => ai),
        research: jest.fn(async () => (ai.confident ? { ...ai, sourceUrl: 'https://www.1mg.com/x' } : null)),
        findCompany: jest.fn(async () => null),
        classify: jest.fn(async () => null),
      } as any,
      {} as any,
    );
    await svc.processRow(row, true, want);
    return { row, rows, ai: svc.ai };
  };
  const blankRow = () => ({ id: 'r1', originalName: 'telma 40 tab', company: null, composition: null, description: null });

  it('fills only the ticked fields', async () => {
    const { row } = await run1(blankRow(), ['spelling', 'pageIntro', 'faq']);
    expect(row.name.toLowerCase()).toBe('telma 40 tablet');
    expect(row.pageIntro).toBe('Intro');
    expect(row.faq).toEqual([{ question: 'Q', answer: 'A' }]);
    expect(row.sideEffects).toBeUndefined();
    expect(row.company).toBeNull();
  });
  it('keeps the supplier\'s own value instead of overwriting it', async () => {
    const { row } = await run1({ ...blankRow(), company: 'Supplier Co' }, ['company']);
    expect(row.company).toBe('Supplier Co'); // the AI's 'Glenmark' did not replace it
  });
  it('leaves the name alone when spelling is not ticked', async () => {
    const { row } = await run1(blankRow(), ['company']);
    expect(row.name).not.toBe('Telma 40 Tablet'); // the AI's spelling was not applied
    expect(row.name.toLowerCase()).toBe('telma 40 tablet'); // rule-based short-form expansion only
  });
  it('makes no AI call at all when nothing is ticked', async () => {
    const { row, ai } = await run1(blankRow(), []);
    expect(ai.enrich).not.toHaveBeenCalled();
    expect(row.aiStatus).toBe('SKIPPED');
  });
  it('marks AI-written medical text so "Approve all clean" waits for a person', async () => {
    const { row } = await run1(blankRow(), ['sideEffects']);
    expect(row.reasons).toContain('AI_WRITTEN');
    const plain = await run1(blankRow(), ['company']);
    expect(plain.row.reasons).not.toContain('AI_WRITTEN');
  });
  it('never takes product text from the AI memory, only from the web lookup', async () => {
    const { row, ai } = await run1(blankRow(), ['composition', 'description']);
    expect(ai.enrich).not.toHaveBeenCalled();
    expect(ai.research).toHaveBeenCalledWith(expect.any(String), ['composition', 'description'], null);
    expect(row.sourceUrl).toBe('https://www.1mg.com/x');
  });
  it('writes nothing when the AI is unsure', async () => {
    const { row } = await run1(blankRow(), ['pageIntro', 'faq'], { ...aiResult, confident: false } as any);
    expect(row.pageIntro).toBeUndefined();
    expect(row.reasons).toContain('AI_UNSURE');
  });
});

describe('products already on the website', () => {
  it('are not sent to the AI or the web at all', async () => {
    const row: any = { id: 'r1', originalName: 'Telma 40 Tab', company: null };
    const ai = { enrich: jest.fn(), research: jest.fn(), findCompany: jest.fn(), classify: jest.fn() };
    const svc: any = new IntakeProcessorService(
      { intakeRow: { update: async ({ data }: any) => Object.assign(row, data) } } as any,
      ai as any,
      {} as any,
    );
    const live = { keys: new Set([normalizedKey('Telma 40 Tablet')]), skus: new Set<string>() };
    await svc.processRow(row, true, ['spelling', 'company', 'categories', 'composition'], [], live);
    for (const call of Object.values(ai)) expect(call).not.toHaveBeenCalled();
    expect(row.aiStatus).toBe('ON_SITE');
  });
});

describe('not wasting credits', () => {
  const setup = (originalName: string, ai: any) => {
    const row: any = { id: 'r1', originalName, company: null };
    const svc: any = new IntakeProcessorService(
      { intakeRow: { update: async ({ data }: any) => Object.assign(row, data) } } as any,
      ai,
      {} as any,
    );
    return { row, svc };
  };
  const mocks = () => ({ research: jest.fn(), findCompany: jest.fn(async () => null), classify: jest.fn(async () => null) });
  const subs = [{ name: 'Tablet', category: { name: 'Ethical' } }];

  it('rejects a name with no words in it without calling the AI', async () => {
    for (const name of ['1%', '100mg/325mg/250mg Tablet']) {
      const ai = mocks();
      const { row, svc } = setup(name, ai);
      await svc.processRow(row, true, ['company', 'categories', 'composition'], subs);
      for (const call of Object.values(ai)) expect(call).not.toHaveBeenCalled();
      expect(row.status).toBe('REJECTED');
    }
  });

  it('stops at a missing category before any web search', async () => {
    const ai = mocks();
    const { row, svc } = setup('Zzqx Qwer', ai);
    await svc.processRow(row, true, ['company', 'categories', 'composition'], subs);
    expect(ai.classify).toHaveBeenCalled();
    expect(ai.findCompany).not.toHaveBeenCalled();
    expect(ai.research).not.toHaveBeenCalled();
  });

  it('does not search for details when the company is not found', async () => {
    const ai = mocks();
    const { row, svc } = setup('Zzqx Qwer Tablet', ai);
    await svc.processRow(row, true, ['company', 'composition'], subs);
    expect(ai.findCompany).toHaveBeenCalled();
    expect(ai.research).not.toHaveBeenCalled();
  });
});

describe('"Check duplicates" unticked', () => {
  it('does not read the website catalogue or flag its products', async () => {
    const findMany = jest.fn();
    const update = jest.fn();
    const prisma: any = {
      masterProduct: { findMany },
      category: { findMany: jest.fn().mockResolvedValue([]) },
      subCategory: { findMany: jest.fn().mockResolvedValue([]) },
      intakeBatch: { findUnique: jest.fn().mockResolvedValue({ generate: ['noWebsiteCheck'] }) },
      intakeRow: {
        findMany: jest.fn()
          .mockResolvedValueOnce([{ id: '1', rowNumber: 1, seller: null, sku: 'PB1', normalizedKey: 'x', status: 'READY', reasons: [] }])
          .mockResolvedValue([]),
        update,
      },
    };
    await new IntakeProcessorService(prisma, {} as any, {} as any).detectDuplicates('b');
    expect(findMany).not.toHaveBeenCalled();
    expect(update.mock.calls[0][0].data).toMatchObject({ dupType: 'NONE', status: 'READY' });
  });
});

describe('draft descriptions for products already on the website', () => {
  const mkSvc = (research: jest.Mock, rows: any[] = []) => {
    const update = jest.fn(async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id) ?? {}, data));
    const prisma: any = {
      intakeRow: {
        update,
        findMany: jest.fn().mockResolvedValueOnce(rows.map((r) => ({ ...r }))).mockResolvedValue([]),
      },
    };
    const svc: any = new IntakeProcessorService(prisma, { research } as any, {} as any);
    return { svc, update, prisma };
  };

  it('uses the web lookup, stores the draft and the source, and never touches the name', async () => {
    const research = jest.fn(async () => ({ description: 'Telma 40 Tablet is ...', sourceUrl: 'https://www.1mg.com/x' }));
    const { svc, update } = mkSvc(research);
    await svc.processDescriptionRow({ id: 'r1', name: 'Telma 40 Tablet', company: 'Glenmark', description: null }, true);
    expect(research).toHaveBeenCalledWith('Telma 40 Tablet', ['description'], 'Glenmark');
    const data = update.mock.calls[0][0].data;
    expect(data).toMatchObject({ description: 'Telma 40 Tablet is ...', sourceUrl: 'https://www.1mg.com/x', status: 'READY', aiStatus: 'DONE' });
    expect(data.reasons).toContain('AI_WRITTEN');
    expect(data.name).toBeUndefined();
  });

  it('writes nothing when no trusted page matches', async () => {
    const { svc, update } = mkSvc(jest.fn(async () => null));
    await svc.processDescriptionRow({ id: 'r1', name: 'Obscure 5', description: null }, true);
    const data = update.mock.calls[0][0].data;
    expect(data.description).toBeUndefined();
    expect(data.reasons).toContain('AI_UNSURE');
  });

  it('never overwrites a description that is already there', async () => {
    const research = jest.fn();
    const { svc } = mkSvc(research);
    await svc.processDescriptionRow({ id: 'r1', name: 'X', description: 'Existing text' }, true);
    expect(research).not.toHaveBeenCalled();
  });

  it('sends rows with no draft, or an opening copied from another product, to review', async () => {
    const rows = [
      { id: 'a', rowNumber: 1, description: 'Paracetamol 500 mg tablet eases mild pain and fever in adults', reasons: ['AI_WRITTEN'], aiStatus: 'DONE' },
      { id: 'b', rowNumber: 2, description: 'Paracetamol 500 mg tablet eases mild pain and fever in adults and kids', reasons: ['AI_WRITTEN'], aiStatus: 'DONE' },
      { id: 'c', rowNumber: 3, description: null, reasons: ['AI_UNSURE'], aiStatus: 'UNSURE' },
      { id: 'd', rowNumber: 4, description: 'A different and original opening about this medicine for buyers', reasons: ['AI_WRITTEN'], aiStatus: 'DONE' },
    ];
    const { svc } = mkSvc(jest.fn(), rows);
    await svc.flagDescriptionReview('b');
    const by = Object.fromEntries(rows.map((r: any) => [r.id, r]));
    expect(by.a.status).toBe('READY');
    expect(by.b.status).toBe('NEEDS_REVIEW');
    expect(by.b.reasons).toContain('DESC_SIMILAR');
    expect(by.c.status).toBe('NEEDS_REVIEW');
    expect(by.c.reasons).toContain('NO_DRAFT');
    expect(by.d.status).toBe('READY');
  });
});
