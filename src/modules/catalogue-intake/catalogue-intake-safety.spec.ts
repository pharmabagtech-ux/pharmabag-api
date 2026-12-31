import * as fs from 'fs';
import * as path from 'path';

/**
 * THE RULE (set by the owner, do not relax):
 *
 *   Catalogue Intake must NEVER delete or change anything on the live website.
 *   Duplicates are removed ONLY from the new list being uploaded (the
 *   intake_rows staging table). Live data is read-only to this module.
 *
 * This test fails the build if any file in this module writes to a table other
 * than its own two staging tables, or uses raw SQL.
 */
const ALLOWED_WRITE_MODELS = new Set(['intakeBatch', 'intakeRow']);
const WRITES = /\b(create|createMany|update|updateMany|upsert|delete|deleteMany)\b/;

const files = fs
  .readdirSync(__dirname)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
  .map((f) => ({ f, src: fs.readFileSync(path.join(__dirname, f), 'utf8') }));

describe('catalogue intake never touches the live website', () => {
  it('only writes to its own staging tables', () => {
    const offenders: string[] = [];
    for (const { f, src } of files) {
      const re = /prisma\.(\w+)\.(\w+)\s*\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const [, model, method] = m;
        if (WRITES.test(method) && !ALLOWED_WRITE_MODELS.has(model)) offenders.push(`${f}: prisma.${model}.${method}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('uses no raw SQL or $transaction that could bypass that check', () => {
    const offenders = files
      .filter(({ src }) => /\$(executeRaw|queryRaw|executeRawUnsafe|queryRawUnsafe|transaction)/.test(src))
      .map(({ f }) => f);
    expect(offenders).toEqual([]);
  });

  it('reads the live catalogue only through findMany/findUnique/count', () => {
    const liveModels = ['masterProduct', 'product', 'category', 'subCategory', 'company', 'chemicalComposition', 'masterProductImage'];
    const bad: string[] = [];
    for (const { f, src } of files) {
      for (const model of liveModels) {
        const re = new RegExp(`prisma\\.${model}\\.(\\w+)\\s*\\(`, 'g');
        let m: RegExpExecArray | null;
        while ((m = re.exec(src))) if (!/^(findMany|findUnique|findFirst|count)$/.test(m[1])) bad.push(`${f}: ${model}.${m[1]}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
