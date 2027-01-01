/**
 * Rebuilds data/medicine-companies.tsv.gz (name key -> manufacturer) from
 * indian_medicine_data.csv of github.com/junioralive/Indian-Medicine-Dataset.
 * A name that maps to more than one company is left out: never guess.
 *
 *   npx ts-node scripts/build-company-list.ts <path to the csv>
 */
import * as fs from 'fs';
import * as zlib from 'zlib';
const csv = require('csv-parser');
import { normalizedKey } from '../src/modules/catalogue-intake/intake-text.util';

async function main() {
const rows: Record<string, string>[] = [];
for await (const r of fs.createReadStream(process.argv[2]).pipe(csv())) rows.push(r);
const found = new Map<string, string | null>();
for (const r of rows) {
  const key = normalizedKey(r.name);
  const company = (r.manufacturer_name ?? '').replace(/\s+/g, ' ').trim();
  if (!key || !company) continue;
  if (!found.has(key)) found.set(key, company);
  else if (found.get(key)?.toLowerCase() !== company.toLowerCase()) found.set(key, null);
}
const lines = [...found].filter(([, c]) => c).map(([k, c]) => `${k}\t${c}`).sort();
fs.writeFileSync('data/medicine-companies.tsv.gz', zlib.gzipSync(lines.join('\n'), { level: 9 }));
console.log(`${lines.length} names written`);
}
void main();
