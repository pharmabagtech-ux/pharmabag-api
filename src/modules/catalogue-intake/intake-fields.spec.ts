import { ALL_GENERATE_KEYS, parseGenerate } from './intake-fields';
import { IntakeAiService, buildSystemPrompt } from './intake-ai.service';

describe('parseGenerate', () => {
  it('means everything when nothing was chosen', () => {
    expect(parseGenerate(undefined)).toEqual(ALL_GENERATE_KEYS);
    expect(parseGenerate('')).toEqual(ALL_GENERATE_KEYS);
    expect(parseGenerate('not json')).toEqual(ALL_GENERATE_KEYS);
  });
  it('keeps only known keys, from JSON text or an array', () => {
    expect(parseGenerate('["faq","bogus","seo"]')).toEqual(['faq', 'seo']);
    expect(parseGenerate(['company'])).toEqual(['company']);
  });
  it('an explicit empty list means nothing', () => {
    expect(parseGenerate('[]')).toEqual([]);
  });
});

describe('AI prompt', () => {
  it('asks only for the ticked fields', () => {
    const { prompt } = buildSystemPrompt(['faq', 'seo']);
    expect(prompt).toContain('"faq"');
    expect(prompt).toContain('"metaTitle"');
    expect(prompt).not.toContain('"sideEffects"');
    expect(prompt).not.toContain('"company"');
  });
  it('forbids guessing, prices and doses', () => {
    const { prompt } = buildSystemPrompt(ALL_GENERATE_KEYS);
    expect(prompt).toMatch(/NEVER guess/);
    expect(prompt).toMatch(/Never state prices/);
    expect(prompt).toMatch(/dose/);
  });
  it('asks for more room when more is requested', () => {
    expect(buildSystemPrompt(ALL_GENERATE_KEYS).maxTokens).toBeGreaterThan(buildSystemPrompt(['company']).maxTokens);
  });
});

describe('AI reply parsing', () => {
  const ai = new IntakeAiService({ get: () => undefined } as any);
  it('reads page content and FAQ pairs, dropping broken pairs', () => {
    const r = ai.parse(
      JSON.stringify({
        correctedName: 'Telma 40 Tablet', confident: true, pageIntro: 'A tablet.',
        faq: [{ question: 'What is it?', answer: 'A tablet.' }, { question: 'No answer' }, 'junk'],
        metaTitle: 'Telma 40 Tablet',
      }),
      'telma 40',
    );
    expect(r.confident).toBe(true);
    expect(r.pageIntro).toBe('A tablet.');
    expect(r.faq).toEqual([{ question: 'What is it?', answer: 'A tablet.' }]);
    expect(r.sideEffects).toBeNull();
  });
  it('ignores everything when not confident', () => {
    const r = ai.parse('{"confident": false, "pageIntro": "made up"}', 'x');
    expect(r.pageIntro).toBeNull();
    expect(r.confident).toBe(false);
  });
});
