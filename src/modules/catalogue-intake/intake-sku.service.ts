import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';

const PREFIX = 'PB';

/**
 * Hands out the next free SKU: the lowest unused number first (so gaps left by
 * deleted products are reused), and only then numbers above the current
 * highest. Pure and in-memory so the rule can be tested exhaustively.
 *
 * It only ever hands out numbers that are NOT in `taken`; it has no way to
 * change an existing SKU.
 */
export class SkuAllocator {
  private readonly taken = new Set<number>();
  private pointer = 1;

  constructor(takenSkus: Iterable<string | null | undefined>, private readonly prefix = PREFIX) {
    const re = new RegExp(`^${prefix}(\\d+)$`, 'i');
    for (const s of takenSkus) {
      const m = re.exec((s ?? '').trim());
      if (m) this.taken.add(parseInt(m[1], 10));
    }
  }

  next(): string {
    while (this.taken.has(this.pointer)) this.pointer++;
    this.taken.add(this.pointer);
    return `${this.prefix}${this.pointer}`;
  }
}

@Injectable()
export class IntakeSkuService {
  /** Serialises assignment so two requests in this process cannot hand out the same number. */
  private lock: Promise<unknown> = Promise.resolve();

  constructor(private readonly prisma: PrismaService) {}

  assignSkus(batchId: string, onlyRowId?: string): Promise<{ assigned: number }> {
    const run = this.lock.then(() => this.doAssign(batchId, onlyRowId));
    this.lock = run.catch(() => undefined);
    return run;
  }

  private async doAssign(batchId: string, onlyRowId?: string) {
    // Every SKU that is already spoken for. Soft-deleted catalogue products are
    // INCLUDED on purpose: their row still holds the unique SKU, so reusing the
    // number would make the later upload fail.
    const taken: string[] = [];

    let cursor: string | undefined;
    for (;;) {
      const page = await this.prisma.masterProduct.findMany({
        where: { sku: { not: null } },
        select: { id: true, sku: true },
        orderBy: { id: 'asc' },
        take: 5000,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (!page.length) break;
      page.forEach((p) => taken.push(p.sku as string));
      cursor = page[page.length - 1].id;
      if (page.length < 5000) break;
    }

    // SKUs already given to rows in ANY upload (so two batches never claim the
    // same number before either has been published).
    let after: string | undefined;
    for (;;) {
      const page = await this.prisma.intakeRow.findMany({
        where: { sku: { not: null }, status: { not: 'REJECTED' } },
        select: { id: true, sku: true },
        orderBy: { id: 'asc' },
        take: 5000,
        ...(after ? { skip: 1, cursor: { id: after } } : {}),
      });
      if (!page.length) break;
      page.forEach((r) => taken.push(r.sku as string));
      after = page[page.length - 1].id;
      if (page.length < 5000) break;
    }

    const alloc = new SkuAllocator(taken);

    const rows = await this.prisma.intakeRow.findMany({
      where: {
        batchId,
        sku: null,
        status: { in: ['READY', 'NEEDS_REVIEW', 'APPROVED'] },
        // Do not burn numbers on rows that look like duplicates, unless an
        // admin has said they are not.
        OR: [{ dupType: { in: ['NONE', 'OTHER_SELLER'] } }, { dupDecision: 'NOT_DUPLICATE' }],
        ...(onlyRowId ? { id: onlyRowId } : {}),
      },
      orderBy: { rowNumber: 'asc' },
      select: { id: true },
    });

    for (const r of rows) {
      await this.prisma.intakeRow.update({ where: { id: r.id }, data: { sku: alloc.next() } });
    }
    return { assigned: rows.length };
  }
}
