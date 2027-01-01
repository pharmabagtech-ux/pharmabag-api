import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { Logger } from '@nestjs/common';
import { normalizedKey } from './intake-text.util';

const FILE = path.join('data', 'medicine-companies.tsv.gz');
let list: Map<string, string> | null = null;

function load(): Map<string, string> {
  // The app folder, whether started from it or from dist/.
  const roots = [process.cwd(), ...[3, 4, 5].map((n) => path.resolve(__dirname, ...Array(n).fill('..')))];
  const file = roots.map((r) => path.join(r, FILE)).find((f) => fs.existsSync(f));
  if (!file) {
    new Logger('IntakeCompany').warn(`${FILE} not found: company names will not be filled from the list`);
    return new Map();
  }
  const text = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8');
  return new Map(text.split('\n').map((l) => l.split('\t') as [string, string]));
}

/** Manufacturer of exactly this product name, or null. No guessing. */
export function companyFor(name: string): string | null {
  list ??= load();
  return list.get(normalizedKey(name)) ?? null;
}
