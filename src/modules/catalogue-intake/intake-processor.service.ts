import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../database/prisma.service';
import { AiAuthError, IntakeAiService, isRandomName } from './intake-ai.service';
import { IntakeSkuService } from './intake-sku.service';
import { DESCRIPTIONS_KIND, NO_WEBSITE_CHECK, parseGenerate, parseTicks } from './intake-fields';
import { companyFor } from './intake-company.util';
import { expandShortForms, formCandidates, normalizedKey, sellerKey } from './intake-text.util';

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
  private live: { at: number; keys: Set<string>; skus: Set<string> } | null = null;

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

  /** Names and SKUs already on the website; re-read at most every 5 minutes. */
  private async liveProducts() {
    if (this.live && Date.now() - this.live.at < 300_000) return this.live;
    const keys = new Set<string>();
    const skus = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await this.prisma.masterProduct.findMany({
        where: { deletedAt: null },
        select: { id: true, name: true, sku: true },
        orderBy: { id: 'asc' },
        take: 5000,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      for (const p of page) {
        const k = normalizedKey(p.name);
        if (k) keys.add(k);
        if (p.sku) skus.add(p.sku.trim().toLowerCase());
      }
      if (page.length < 5000) break;
      cursor = page[page.length - 1].id;
    }
    this.live = { at: Date.now(), keys, skus };
    return this.live;
  }

  private async processBatch(batchId: string) {
    const batch = await this.prisma.intakeBatch.findUnique({ where: { id: batchId }, select: { generate: true, kind: true } });
    const want = parseGenerate(batch?.generate);
    const descriptionsOnly = batch?.kind === DESCRIPTIONS_KIND;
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
    const subs = descriptionsOnly
      ? []
      : await this.prisma.subCategory.findMany({ select: { name: true, category: { select: { name: true } } } });
    // With "Check duplicates" unticked nothing counts as already on the website.
    const live = descriptionsOnly || parseTicks(batch?.generate).includes(NO_WEBSITE_CHECK)
      ? { keys: new Set<string>(), skus: new Set<string>() }
      : await this.liveProducts();
    let fatal: string | null = null;

    for (let i = 0; i < rows.length && !fatal; i += CONCURRENCY) {
      const slice = rows.slice(i, i + CONCURRENCY);
      await Promise.all(
        slice.map(async (row) => {
          try {
            if (descriptionsOnly) await this.processDescriptionRow(row, aiOn);
            else await this.processRow(row, aiOn, want, subs, live);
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

  /**
   * A product already on the website, asked for a draft description. The
   * facts come from a trusted web page (same lookup and checks as new
   * products); the wording is the AI's own. Nothing here touches the product.
   */
  private async processDescriptionRow(row: Record<string, any>, aiOn: boolean) {
    const data: Record<string, any> = { aiStatus: 'SKIPPED' };
    const reasons: string[] = [];
    const blank = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

    if (aiOn && blank(row.description)) {
      const found: any = await this.ai.research(row.name, ['description'], row.company);
      if (found && !blank(found.description)) {
        data.description = found.description;
        data.sourceUrl = found.sourceUrl;
        data.aiStatus = 'DONE';
        reasons.push('AI_WRITTEN');
      } else {
        data.aiStatus = 'UNSURE';
        reasons.push('AI_UNSURE');
      }
    }
    await this.prisma.intakeRow.update({
      where: { id: row.id },
      data: { ...data, reasons, lastError: null, status: 'READY' },
    });
  }

  private async processRow(
    row: Record<string, any>,
    aiOn: boolean,
    want: string[] = parseGenerate(undefined),
    subs: { name: string; category: { name: string } }[] = [],
    live: { keys: Set<string>; skus: Set<string> } = { keys: new Set(), skus: new Set() },
  ) {
    // Step 1 - rules: always applied, no AI needed.
    let name = expandShortForms(row.originalName);
    const data: Record<string, any> = {};
    const reasons: string[] = [];

    const subFor = (main: string | null | undefined, from: string): string | undefined => {
      const m = main?.trim().toLowerCase();
      for (const c of formCandidates(from)) {
        const hit = subs.find((s) => s.name.toLowerCase() === c.toLowerCase() && (!m || s.category.name.toLowerCase() === m));
        if (hit) return hit.name;
      }
      return undefined;
    };
    // Company is never taken from the AI's memory: it comes from the reference list,
    // or else from a web search (below). A wrong manufacturer is worse than none.
    // Only spelling comes from the AI's own knowledge. Company, categories and
    // the product text are looked up further down.
    // A name with no words in it is rejected before anything is spent on it.
    if (isRandomName(name)) {
      await this.prisma.intakeRow.update({
        where: { id: row.id },
        data: { name, normalizedKey: normalizedKey(name), reasons: ['JUNK_NAME'], aiStatus: 'SKIPPED', lastError: null, status: 'REJECTED' },
      });
      return;
    }

    // A product already on the website costs nothing: no AI call, no web search.
    // (Unless an admin has said it is not a duplicate.)
    const onSite = () =>
      row.dupDecision !== 'NOT_DUPLICATE' &&
      (live.keys.has(normalizedKey(name)) || (!!row.sku && live.skus.has(row.sku.trim().toLowerCase())));
    // The name is never rewritten from the AI's memory: it once turned one
    // medicine into another. "Fix spelling" is the short-form rules above only.
    data.aiStatus = 'SKIPPED';

    if (onSite()) {
      await this.prisma.intakeRow.update({
        where: { id: row.id },
        data: { name, normalizedKey: normalizedKey(name), reasons: [], aiStatus: 'ON_SITE', lastError: null, status: 'READY' },
      });
      return;
    }

    if (!row.category2 && row.category1) {
      const form = subFor(row.category1, name);
      if (form) data.category2 = form;
    }

    // No category in the file: the AI picks one of the site's own pairs.
    if (want.includes('categories') && aiOn && !(row.category1 && (row.category2 || data.category2))) {
      const main = row.category1?.trim().toLowerCase();
      const pairs = subs
        .filter((s) => !main || s.category.name.toLowerCase() === main)
        .map((s) => ({ main: s.category.name, sub: s.name }));
      const pick = pairs.length ? await this.ai.classify(name, pairs) : null;
      if (pick) {
        if (!row.category1) data.category1 = pick.main;
        // A form written in the name ("... Tablet") beats the AI's choice.
        if (!row.category2) data.category2 = subFor(pick.main, name) ?? pick.sub;
        if (!reasons.includes('AI_WRITTEN')) reasons.push('AI_WRITTEN');
      }
    }

    // Stop paying for a row as soon as something asked for cannot be found.
    const noCategory =
      want.includes('categories') && !((row.category1 || data.category1) && (row.category2 || data.category2));

    if (want.includes('company') && !row.company) {
      let hit = companyFor(name);
      if (!hit && aiOn && !noCategory) {
        hit = await this.ai.findCompany(name);
        // Found on the web: a person checks it before "Approve all clean" takes it.
        if (hit && !reasons.includes('AI_WRITTEN')) reasons.push('AI_WRITTEN');
      }
      if (hit) data.company = hit;
    }

    // Product-page text: only from a web source, only into blank fields.
    const columns: Record<string, string[]> = {
      composition: ['composition'], description: ['description'], pageIntro: ['pageIntro'], faq: ['faq'],
      directionsForUse: ['directionsForUse'], safetyAdvice: ['safetyAdvice'], sideEffects: ['sideEffects'],
      therapeuticClass: ['therapeuticClass'], packSize: ['packSize'], storageAndHandling: ['storageAndHandling'],
      seo: ['metaTitle', 'metaDescription'],
    };
    const blank = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
    const keys = want.filter((k) => columns[k]?.some((c) => blank(row[c])));
    const noCompany = want.includes('company') && !(row.company || data.company);
    if (aiOn && keys.length && !noCategory && !noCompany) {
      const found: any = await this.ai.research(name, keys, data.company ?? row.company);
      if (found) {
        for (const c of keys.flatMap((k) => columns[k])) {
          if (blank(row[c]) && !blank(found[c])) data[c] = found[c];
        }
        data.sourceUrl = found.sourceUrl;
        data.aiStatus = 'DONE';
        if (!reasons.includes('AI_WRITTEN')) reasons.push('AI_WRITTEN');
      } else {
        // No trusted page for exactly this product: leave blank for a person.
        data.aiStatus = 'UNSURE';
        if (!reasons.includes('AI_UNSURE')) reasons.push('AI_UNSURE');
      }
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
    const kindRow = await this.prisma.intakeBatch.findUnique({ where: { id: batchId }, select: { kind: true } });
    if (kindRow?.kind === DESCRIPTIONS_KIND) {
      await this.flagDescriptionReview(batchId);
      await this.prisma.intakeBatch.update({
        where: { id: batchId },
        data: { status: 'READY_FOR_REVIEW', finishedAt: new Date(), lastError: null },
      });
      this.logger.log(`Description batch ${batchId} finished processing`);
      return;
    }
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
   * Description drafts: a row needs a person when there is no draft, or when
   * its opening is the same as another product's (search engines treat
   * near-identical text across pages as duplicate content).
   */
  async flagDescriptionReview(batchId: string) {
    const opening = (t: string) => t.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter(Boolean).slice(0, 10).join(' ');
    const seen = new Map<string, number>();
    let after = 0;
    for (;;) {
      const rows = await this.prisma.intakeRow.findMany({
        where: { batchId, rowNumber: { gt: after }, status: { in: ['READY', 'NEEDS_REVIEW'] } },
        orderBy: { rowNumber: 'asc' },
        take: 5000,
        select: { id: true, rowNumber: true, description: true, reasons: true, aiStatus: true },
      });
      if (!rows.length) break;
      after = rows[rows.length - 1].rowNumber;
      for (const r of rows) {
        const reasons = new Set(r.reasons.filter((x) => x !== 'DESC_SIMILAR' && x !== 'NO_DRAFT'));
        const text = (r.description ?? '').trim();
        if (!text) reasons.add('NO_DRAFT');
        const key = opening(text);
        if (key) {
          const first = seen.get(key);
          if (first !== undefined) reasons.add('DESC_SIMILAR');
          else seen.set(key, r.rowNumber);
        }
        const needsHuman = reasons.has('NO_DRAFT') || reasons.has('DESC_SIMILAR') || reasons.has('AI_UNSURE');
        await this.prisma.intakeRow.update({
          where: { id: r.id },
          data: { reasons: [...reasons], status: needsHuman ? 'NEEDS_REVIEW' : 'READY' },
        });
      }
    }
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
    const genBatch = await this.prisma.intakeBatch.findUnique({ where: { id: batchId }, select: { generate: true } });
    const checkWebsite = !parseTicks(genBatch?.generate).includes(NO_WEBSITE_CHECK);
    while (checkWebsite) {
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
      this.prisma.subCategory.findMany({ select: { name: true, category: { select: { name: true } } } }),
    ]);
    const catSet = new Set(cats.map((c) => c.name.trim().toLowerCase()));
    const subSet = new Set(subs.map((c) => c.name.trim().toLowerCase()));

    const pairSet = new Set(
      subs.filter((c: any) => c.category).map((c: any) => `${c.category.name}|${c.name}`.trim().toLowerCase()),
    );

    const wantSet = new Set(parseGenerate(genBatch?.generate));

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

        // Only what the admin asked for counts as missing: an unticked field is not an error.
        // A product already on the website was deliberately not filled in.
        const missing = !(dupType === 'EXISTING' && r.dupDecision !== 'NOT_DUPLICATE') && (
          (wantSet.has('company') && !r.company) ||
          (wantSet.has('categories') && (!r.category1 || !r.category2)) ||
          (!!r.category1 && !r.category2) ||
          (wantSet.has('composition') && !r.composition));
        if (missing) reasons.add('MISSING_FIELDS');

        // An admin's earlier decision on this row stands.
        const decided = r.dupDecision === 'NOT_DUPLICATE';
        const flaggedDup = (dupType === 'IN_BATCH' || dupType === 'EXISTING') && !decided;
        const badCategory =
          (!!r.category1 && !catSet.has(r.category1.trim().toLowerCase())) ||
          (!!r.category2 && !subSet.has(r.category2.trim().toLowerCase())) ||
          (!!r.category1 && !!r.category2 && pairSet.size > 0 &&
            !pairSet.has(`${r.category1.trim()}|${r.category2.trim()}`.toLowerCase()));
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
