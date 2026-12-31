import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AiAuthError, IntakeAiService } from './intake-ai.service';
import { IntakeSkuService } from './intake-sku.service';
import { expandShortForms, normalizedKey, sellerKey } from './intake-text.util';

const TICK_MS = 2_000;
const CLAIM_SIZE = 20;
const CONCURRENCY = 5;
const MAX_ATTEMPTS = 3;

/**
 * Background worker. All state lives in the database, so a restart, deploy or
 * crash simply resumes: rows left PROCESSING are put back to PENDING on boot.
 * It runs inside the API process (one EC2 instance) - no extra infrastructure.
 */
@Injectable()
export class IntakeProcessorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(IntakeProcessorService.name);
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: IntakeAiService,
    private readonly skus: IntakeSkuService,
  ) {}

  async onModuleInit() {
    try {
      const reset = await this.prisma.intakeRow.updateMany({
        where: { status: 'PROCESSING' },
        data: { status: 'PENDING' },
      });
      if (reset.count) this.logger.log(`Resumed ${reset.count} row(s) left mid-processing`);
    } catch (err: any) {
      // The intake tables may not be migrated yet; never block the API booting.
      this.logger.warn(`Catalogue intake not started: ${err?.message}`);
      return;
    }
    this.timer = setInterval(() => void this.tick(), TICK_MS);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const batches = await this.prisma.intakeBatch.findMany({
        where: { status: 'PROCESSING' },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
      });
      for (const b of batches) {
        await this.processBatch(b.id);
      }
    } catch (err: any) {
      this.logger.error(`Intake tick failed: ${err?.message}`, err?.stack);
    } finally {
      this.busy = false;
    }
  }

  private async processBatch(batchId: string) {
    const rows = await this.prisma.intakeRow.findMany({
      where: { batchId, status: 'PENDING' },
      orderBy: { rowNumber: 'asc' },
      take: CLAIM_SIZE,
    });

    if (rows.length === 0) {
      const inFlight = await this.prisma.intakeRow.count({ where: { batchId, status: 'PROCESSING' } });
      if (inFlight === 0) await this.finishBatch(batchId);
      return;
    }

    await this.prisma.intakeRow.updateMany({
      where: { id: { in: rows.map((r) => r.id) }, status: 'PENDING' },
      data: { status: 'PROCESSING' },
    });

    const aiOn = this.ai.isConfigured();
    let fatal: string | null = null;

    for (let i = 0; i < rows.length && !fatal; i += CONCURRENCY) {
      const slice = rows.slice(i, i + CONCURRENCY);
      await Promise.all(
        slice.map(async (row) => {
          try {
            await this.processRow(row, aiOn);
          } catch (err: any) {
            if (err instanceof AiAuthError) {
              fatal = err.message;
              // Not this row's fault: put it back.
              await this.prisma.intakeRow.update({ where: { id: row.id }, data: { status: 'PENDING' } });
              return;
            }
            const attempts = row.attempts + 1;
            await this.prisma.intakeRow.update({
              where: { id: row.id },
              data: {
                attempts,
                lastError: String(err?.message ?? err).slice(0, 500),
                status: attempts >= MAX_ATTEMPTS ? 'FAILED' : 'PENDING',
              },
            });
          }
        }),
      );
    }

    if (fatal) {
      // Release anything we claimed but did not get to, then stop the batch with
      // a message the admin can act on.
      await this.prisma.intakeRow.updateMany({
        where: { batchId, status: 'PROCESSING' },
        data: { status: 'PENDING' },
      });
      await this.prisma.intakeBatch.update({
        where: { id: batchId },
        data: { status: 'PAUSED', lastError: fatal },
      });
      this.logger.error(`Batch ${batchId} paused: ${fatal}`);
    }
  }

  private async processRow(row: { id: string; name: string; originalName: string; attempts: number }, aiOn: boolean) {
    // Step 1 - rules: always applied, no AI needed.
    let name = expandShortForms(row.originalName);
    const data: Record<string, any> = {};
    const reasons: string[] = [];

    if (aiOn) {
      const r = await this.ai.enrich(name);
      if (r.confident) {
        name = r.correctedName;
        Object.assign(data, {
          company: r.company,
          category1: r.category1,
          category2: r.category2,
          category3: r.category3,
          composition: r.composition,
          description: r.description,
          aiStatus: 'DONE',
        });
      } else {
        // Unsure: leave the fields blank, never fill a guess.
        data.aiStatus = 'UNSURE';
        reasons.push('AI_UNSURE');
      }
    } else {
      data.aiStatus = 'SKIPPED';
    }

    await this.prisma.intakeRow.update({
      where: { id: row.id },
      data: {
        ...data,
        name,
        normalizedKey: normalizedKey(name),
        reasons,
        lastError: null,
        // Final status is decided once duplicates are known (finishBatch).
        status: 'READY',
      },
    });
  }

  /**
   * All rows are done: look for duplicates on the corrected names, then decide
   * which rows a human must look at. Safe to run repeatedly (retries).
   */
  async finishBatch(batchId: string) {
    await this.detectDuplicates(batchId);
    // Rows that came without a SKU get the next free one (gaps first). Rows that
    // already have a SKU, and every product on the website, are left alone.
    await this.skus.assignSkus(batchId);
    await this.prisma.intakeBatch.update({
      where: { id: batchId },
      data: { status: 'READY_FOR_REVIEW', finishedAt: new Date(), lastError: null },
    });
    this.logger.log(`Batch ${batchId} finished processing`);
  }

  /**
   * Nothing is ever deleted here. A row is only FLAGGED; an admin decides.
   *
   *  IN_BATCH      same product, same seller, earlier in this file
   *  EXISTING      same name key or same SKU already in the live catalogue
   *  OTHER_SELLER  same product from a different seller - informational only,
   *                it is not a duplicate unless the admin says so
   */
  async detectDuplicates(batchId: string) {
    // Live catalogue lookup (names + SKUs), read once.
    const liveByKey = new Map<string, string>();
    const liveBySku = new Map<string, string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await this.prisma.masterProduct.findMany({
        where: { deletedAt: null },
        select: { id: true, name: true, sku: true },
        orderBy: { id: 'asc' },
        take: 5000,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (!page.length) break;
      for (const p of page) {
        const k = normalizedKey(p.name);
        if (k && !liveByKey.has(k)) liveByKey.set(k, p.id);
        if (p.sku) liveBySku.set(p.sku.trim().toLowerCase(), p.id);
      }
      cursor = page[page.length - 1].id;
      if (page.length < 5000) break;
    }

    // The importer only accepts categories that already exist, so flag a
    // category the site does not have rather than let the upload fail later.
    const [cats, subs] = await Promise.all([
      this.prisma.category.findMany({ select: { name: true } }),
      this.prisma.subCategory.findMany({ select: { name: true } }),
    ]);
    const catSet = new Set(cats.map((c) => c.name.trim().toLowerCase()));
    const subSet = new Set(subs.map((c) => c.name.trim().toLowerCase()));

    const firstBySellerKey = new Map<string, number>(); // seller|key -> rowNumber
    const firstByKey = new Map<string, { rowNumber: number; seller: string }>();

    let after = 0;
    for (;;) {
      const rows = await this.prisma.intakeRow.findMany({
        where: { batchId, rowNumber: { gt: after }, status: { in: ['READY', 'NEEDS_REVIEW', 'APPROVED'] } },
        orderBy: { rowNumber: 'asc' },
        take: 5000,
        select: {
          id: true, rowNumber: true, seller: true, sku: true, normalizedKey: true, status: true,
          reasons: true, company: true, category1: true, category2: true, composition: true,
          dupDecision: true, aiStatus: true,
        },
      });
      if (!rows.length) break;
      after = rows[rows.length - 1].rowNumber;

      for (const r of rows) {
        if (r.status === 'APPROVED' && r.dupDecision) continue;
        const sKey = sellerKey(r.seller);
        const k = r.normalizedKey;
        const reasons = new Set(r.reasons.filter((x) => !x.startsWith('DUP_') && x !== 'MISSING_FIELDS' && x !== 'UNKNOWN_CATEGORY'));

        let dupType = 'NONE';
        let dupOfRowNumber: number | null = null;
        let dupOfProductId: string | null = null;

        const sameSellerFirst = k ? firstBySellerKey.get(`${sKey}|${k}`) : undefined;
        const anyFirst = k ? firstByKey.get(k) : undefined;
        const liveHit =
          (r.sku && liveBySku.get(r.sku.trim().toLowerCase())) || (k ? liveByKey.get(k) : undefined);

        if (sameSellerFirst !== undefined) {
          dupType = 'IN_BATCH';
          dupOfRowNumber = sameSellerFirst;
          reasons.add('DUP_IN_FILE');
        } else if (liveHit) {
          dupType = 'EXISTING';
          dupOfProductId = liveHit;
          reasons.add('DUP_EXISTING');
        } else if (anyFirst && sellerKey(anyFirst.seller) !== sKey) {
          dupType = 'OTHER_SELLER';
          dupOfRowNumber = anyFirst.rowNumber;
          reasons.add('DUP_OTHER_SELLER');
        }

        if (k) {
          if (!firstBySellerKey.has(`${sKey}|${k}`)) firstBySellerKey.set(`${sKey}|${k}`, r.rowNumber);
          if (!firstByKey.has(k)) firstByKey.set(k, { rowNumber: r.rowNumber, seller: r.seller ?? '' });
        }

        const missing = !r.company || !r.category1 || !r.category2 || !r.composition;
        if (missing) reasons.add('MISSING_FIELDS');

        // An admin's earlier decision on this row stands.
        const decided = r.dupDecision === 'NOT_DUPLICATE';
        const flaggedDup = (dupType === 'IN_BATCH' || dupType === 'EXISTING') && !decided;
        const badCategory =
          (!!r.category1 && !catSet.has(r.category1.trim().toLowerCase())) ||
          (!!r.category2 && !subSet.has(r.category2.trim().toLowerCase()));
        if (badCategory) reasons.add('UNKNOWN_CATEGORY');
        const needsHuman = flaggedDup || reasons.has('AI_UNSURE') || missing || badCategory;

        if (r.status === 'APPROVED') {
          // Never silently un-approve; just refresh flags.
          await this.prisma.intakeRow.update({
            where: { id: r.id },
            data: { dupType, dupOfRowNumber, dupOfProductId, reasons: [...reasons] },
          });
          continue;
        }

        await this.prisma.intakeRow.update({
          where: { id: r.id },
          data: {
            dupType,
            dupOfRowNumber,
            dupOfProductId,
            reasons: [...reasons],
            status: needsHuman ? 'NEEDS_REVIEW' : 'READY',
          },
        });
      }
    }
  }
}
