import { SkuAllocator } from './intake-sku.service';

describe('SkuAllocator', () => {
  it('fills gaps left by deleted products first, lowest first, then continues above the highest', () => {
    const a = new SkuAllocator(['PB1', 'PB2', 'PB4', 'PB6', 'PB10']);
    expect([a.next(), a.next(), a.next(), a.next(), a.next(), a.next()]).toEqual([
      'PB3', 'PB5', 'PB7', 'PB8', 'PB9', 'PB11',
    ]);
  });

  it('never hands out a number twice', () => {
    const a = new SkuAllocator(['PB1']);
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i++) seen.add(a.next());
    expect(seen.size).toBe(1000);
    expect(seen.has('PB1')).toBe(false);
  });

  it('treats existing SKUs case-insensitively and ignores other formats', () => {
    const a = new SkuAllocator(['pb1', ' PB2 ', 'ABC-9', '', null, undefined, 'PB3X']);
    expect(a.next()).toBe('PB3');
  });

  it('starts at PB1 when nothing exists', () => {
    expect(new SkuAllocator([]).next()).toBe('PB1');
  });

  it('is fast for a large catalogue with gaps', () => {
    const taken = Array.from({ length: 200_000 }, (_, i) => `PB${i + 1}`).filter((_, i) => i % 50 !== 0);
    const a = new SkuAllocator(taken);
    const t = Date.now();
    const first = a.next();
    for (let i = 0; i < 5000; i++) a.next();
    expect(first).toBe('PB1');
    expect(Date.now() - t).toBeLessThan(1000);
  });
});
