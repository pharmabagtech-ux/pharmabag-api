import { IntakeAiService } from './intake-ai.service';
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

describe('company from web search', () => {
  const ai = new IntakeAiService({ get: () => undefined } as any);
  const searched = { type: 'web_search_tool_result', content: [{ type: 'web_search_result' }] };
  const reply = (o: object) => ({ type: 'text', text: JSON.stringify(o) });

  it('accepts a company for exactly the same product', () => {
    const blocks = [searched, reply({ matchedName: 'Hista 3G Tablet', company: 'Acme Pharma' })];
    expect(ai.parseCompany(blocks, 'Hista 3G TAB')).toBe('Acme Pharma');
  });

  it('rejects a different variant, or an answer given without a search', () => {
    expect(ai.parseCompany([searched, reply({ matchedName: 'Hista 6G Tablet', company: 'Acme' })], 'Hista 3G Tablet')).toBeNull();
    expect(ai.parseCompany([reply({ matchedName: 'Hista 3G Tablet', company: 'Acme' })], 'Hista 3G Tablet')).toBeNull();
  });
});

describe('category chosen by the AI', () => {
  const ai = new IntakeAiService({ get: () => undefined } as any);
  const pairs = [{ main: 'Ethical', sub: 'Tablet' }, { main: 'Surgical', sub: 'Syringe' }];

  it('accepts only a pair that exists on the site', () => {
    expect(ai.parseCategory('{"main":"ethical","sub":"tablet","category3":""}', pairs)).toEqual({ main: 'Ethical', sub: 'Tablet', category3: null });
    expect(ai.parseCategory('{"main":"Surgical","sub":"Tablet"}', pairs)).toBeNull();
    expect(ai.parseCategory('{"main":"","sub":""}', pairs)).toBeNull();
  });
});

describe('product text from web search', () => {
  const ai = new IntakeAiService({ get: () => undefined } as any);
  const url = 'https://www.1mg.com/drugs/hista';
  const run = (o: object, resultUrl = url) =>
    ai.parseResearch(
      [
        { type: 'web_search_tool_result', content: [{ url: resultUrl }] },
        { type: 'text', text: JSON.stringify({ matchedName: 'Hista 3G Tablet', sourceUrl: resultUrl, composition: 'Drug 5mg', ...o }) },
      ],
      'Hista 3G Tablet',
    );

  it('keeps the text and its source when the page is trusted and matches', () => {
    expect(run({})).toMatchObject({ composition: 'Drug 5mg', sourceUrl: url });
  });

  it('rejects an untrusted page, another product, or a URL the search did not return', () => {
    expect(run({}, 'https://some-blog.example/hista')).toBeNull();
    expect(run({ matchedName: 'Hista 6G Tablet' })).toBeNull();
    expect(run({ sourceUrl: 'https://www.1mg.com/drugs/other' })).toBeNull();
  });
});
