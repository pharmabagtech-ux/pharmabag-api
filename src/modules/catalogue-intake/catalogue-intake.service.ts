import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import * as csvParserModule from 'csv-parser';
import { Readable } from 'stream';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../database/prisma.service';
import { IntakeAiService } from './intake-ai.service';
import { IntakeProcessorService } from './intake-processor.service';
import { IntakeSkuService } from './intake-sku.service';
import { cell, normalizedKey } from './intake-text.util';
import { DESCRIPTIONS_KIND, GENERATE_OPTIONS, NO_WEBSITE_CHECK, parseGenerate } from './intake-fields';

const csv = (csvParserModule as any).default || csvParserModule;

const HEADER_ALIASES: Record<string, string> = {
  seller: 'seller',
  sku: 'sku',
  product: 'name',
  'product name': 'name',
  name: 'name',
  company: 'company',
  'category 1': 'category1',
  'main category': 'category1',
  'category 2': 'category2',
  'sub category': 'category2',
  'category 3': 'category3',
  'chemical composition': 'composition',
  composition: 'composition',
  description: 'description',
  'page intro': 'pageIntro',
  'about this product': 'pageIntro',
  'directions for use': 'directionsForUse',
  'safety advice': 'safetyAdvice',
  'side effects': 'sideEffects',
  'therapeutic class': 'therapeuticClass',
  'pack size': 'packSize',
  'storage and handling': 'storageAndHandling',
  'meta title': 'metaTitle',
  'seo title': 'metaTitle',
  'meta description': 'metaDescription',
  'seo description': 'metaDescription',
  'image path': 'imageUrl',
  image: 'imageUrl',
};

const EDITABLE = [
  'name', 'sku', 'seller', 'company', 'category1', 'category2', 'category3',
  'composition', 'description', 'imageUrl', 'pageIntro', 'directionsForUse', 'safetyAdvice',
  'sideEffects', 'therapeuticClass', 'packSize', 'storageAndHandling', 'metaTitle', 'metaDescription',
] as const;

type RowFilter =
  | 'all' | 'pending' | 'ready' | 'needs_review' | 'approved' | 'rejected'
  | 'failed' | 'duplicates' | 'other_seller';

@Injectable()
export class CatalogueIntakeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: IntakeAiService,
    private readonly processor: IntakeProcessorService,
    private readonly skus: IntakeSkuService,
  ) {}

  aiStatus() {
    return { aiConfigured: this.ai.isConfigured(), model: this.ai.model, options: GENERATE_OPTIONS };
  }

  // ─── Upload ────────────────────────────────────────

  private parseCsv(buffer: Buffer): Promise<Record<string, string>[]> {
    return new Promise((resolve, reject) => {
      const rows: Record<string, string>[] = [];
      Readable.from(buffer.toString('utf8'))
        .pipe(csv({ mapHeaders: ({ header }: { header: string }) => header.replace(/^\uFEFF/, '').trim() }))
        .on('data', (r: Record<string, string>) => rows.push(r))
        .on('end', () => resolve(rows))
        .on('error', reject);
    });
  }

  async createBatch(file: { buffer: Buffer; originalname: string }, name: string | undefined, userId?: string, generate?: unknown, defaultCategory?: string, checkWebsite = true) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose a CSV file to upload.');
    if (/\.xlsx?$/i.test(file.originalname)) {
      throw new BadRequestException('Excel files are not supported yet. In Excel use File > Save As > CSV (UTF-8), then upload that.');
    }

    let raw: Record<string, string>[];
    try {
      raw = await this.parseCsv(file.buffer);
    } catch (err: any) {
      throw new BadRequestException(`That file could not be read as a CSV: ${err?.message}`);
    }
    if (raw.length === 0) throw new BadRequestException('The file has no rows.');

    const headers = Object.keys(raw[0]);
    const map: Record<string, string> = {};
    for (const h of headers) {
      const canon = HEADER_ALIASES[h.toLowerCase().replace(/\s+/g, ' ').trim()];
      if (canon && !Object.values(map).includes(canon)) map[h] = canon;
    }
    if (!Object.values(map).includes('name')) {
      throw new BadRequestException('The file needs a "Product" column. Columns found: ' + headers.join(', '));
    }

    // Admin's choice for rows whose file gives no main category. It must already exist.
    let mainCategory: string | null = null;
    if (defaultCategory?.trim()) {
      const hit = await this.prisma.category.findFirst({ where: { name: defaultCategory.trim() } });
      if (!hit) throw new BadRequestException(`Category "${defaultCategory}" does not exist.`);
      mainCategory = hit.name;
    }

    const batch = await this.prisma.intakeBatch.create({
      data: {
        name: (name || file.originalname).slice(0, 120),
        fileName: file.originalname.slice(0, 200),
        totalRows: raw.length,
        createdById: userId ?? null,
        status: 'PROCESSING',
        startedAt: new Date(),
        generate: [...parseGenerate(generate), ...(checkWebsite ? [] : [NO_WEBSITE_CHECK])],
      },
    });

    const CHUNK = 2000;
    for (let i = 0; i < raw.length; i += CHUNK) {
      const data = raw.slice(i, i + CHUNK).map((r, j) => {
        const f: Record<string, string | null> = {};
        for (const [h, canon] of Object.entries(map)) f[canon] = cell(r[h]);
        const original = f.name ?? '';
        const empty = original === '';
        return {
          batchId: batch.id,
          rowNumber: i + j + 1,
          original: r as any,
          seller: f.seller ?? null,
          sku: f.sku ?? null,
          originalName: original,
          name: original,
          company: f.company ?? null,
          category1: f.category1 ?? mainCategory,
          category2: f.category2 ?? null,
          category3: f.category3 ?? null,
          composition: f.composition ?? null,
          description: f.description ?? null,
          pageIntro: f.pageIntro ?? null,
          directionsForUse: f.directionsForUse ?? null,
          safetyAdvice: f.safetyAdvice ?? null,
          sideEffects: f.sideEffects ?? null,
          therapeuticClass: f.therapeuticClass ?? null,
          packSize: f.packSize ?? null,
          storageAndHandling: f.storageAndHandling ?? null,
          metaTitle: f.metaTitle ?? null,
          metaDescription: f.metaDescription ?? null,
          imageUrl: f.imageUrl ?? null,
          normalizedKey: normalizedKey(original),
          // A row with no product name cannot be processed.
          status: empty ? 'REJECTED' : 'PENDING',
          reasons: empty ? ['EMPTY_NAME'] : [],
        };
      });
      await this.prisma.intakeRow.createMany({ data });
    }
    return this.getBatch(batch.id);
  }

  // ─── Existing products: draft descriptions ─────────

  /** How many live products have no description. Read-only. */
  async descriptionCoverage() {
    const live = { deletedAt: null } as const;
    const [total, missing] = await Promise.all([
      this.prisma.masterProduct.count({ where: live }),
      this.prisma.masterProduct.count({ where: { ...live, OR: [{ description: null }, { description: '' }] } }),
    ]);
    return { total, missing };
  }

  /**
   * Start a batch of DRAFT descriptions for live products that have none.
   * Only reads the catalogue. The drafts live in the staging table; nothing is
   * published, and products that already have a description are never included.
   */
  async createDescriptionBatch(name: string | undefined, limit: number | undefined, userId?: string) {
    if (!this.ai.isConfigured()) {
      throw new BadRequestException('The AI is not switched on (no API key on the server), so descriptions cannot be drafted yet.');
    }
    const cap = limit && limit > 0 ? Math.min(Math.floor(limit), 200_000) : 200_000;

    const batch = await this.prisma.intakeBatch.create({
      data: {
        name: (name || 'Missing descriptions').slice(0, 120),
        fileName: 'existing products',
        kind: DESCRIPTIONS_KIND,
        generate: ['description'],
        status: 'UPLOADED',
        totalRows: 0,
        createdById: userId ?? null,
      },
    });

    let created = 0;
    let cursor: string | undefined;
    while (created < cap) {
      const page = await this.prisma.masterProduct.findMany({
        where: { deletedAt: null, OR: [{ description: null }, { description: '' }] },
        select: {
          id: true, sku: true, name: true, manufacturer: true, chemicalComposition: true,
          category: { select: { name: true } }, subCategory: { select: { name: true } },
          company: { select: { name: true } },
        },
        orderBy: { id: 'asc' },
        take: Math.min(2000, cap - created),
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });
      if (!page.length) break;
      cursor = page[page.length - 1].id;
      await this.prisma.intakeRow.createMany({
        data: page.map((p, j) => ({
          batchId: batch.id,
          rowNumber: created + j + 1,
          original: { sku: p.sku, name: p.name, company: p.company?.name ?? p.manufacturer, composition: p.chemicalComposition } as any,
          masterProductId: p.id,
          sku: p.sku,
          originalName: p.name,
          name: p.name,
          company: p.company?.name ?? p.manufacturer ?? null,
          category1: p.category?.name ?? null,
          category2: p.subCategory?.name ?? null,
          composition: p.chemicalComposition ?? null,
          description: null,
          normalizedKey: normalizedKey(p.name),
          status: 'PENDING',
          reasons: [],
        })),
      });
      created += page.length;
    }

    if (created === 0) {
      await this.prisma.intakeBatch.delete({ where: { id: batch.id } });
      throw new BadRequestException('Every product on the website already has a description.');
    }
    await this.prisma.intakeBatch.update({
      where: { id: batch.id },
      data: { totalRows: created, status: 'PROCESSING', startedAt: new Date() },
    });
    return this.getBatch(batch.id);
  }

  // ─── Read ──────────────────────────────────────────

  private async counts(batchId: string) {
    const [byStatus, byDup] = await Promise.all([
      this.prisma.intakeRow.groupBy({ by: ['status'], where: { batchId }, _count: { _all: true } }),
      this.prisma.intakeRow.groupBy({
        by: ['dupType'],
        where: { batchId, dupType: { not: 'NONE' } },
        _count: { _all: true },
      }),
    ]);
    const status: Record<string, number> = {};
    byStatus.forEach((g) => (status[g.status] = g._count._all));
    const dup: Record<string, number> = {};
    byDup.forEach((g) => (dup[g.dupType] = g._count._all));
    // Not named `status`: that would overwrite the batch's own status string.
    return { rowCounts: status, dupCounts: dup };
  }

  async listBatches() {
    const batches = await this.prisma.intakeBatch.findMany({ orderBy: { createdAt: 'desc' }, take: 50 });
    return Promise.all(batches.map(async (b) => ({ ...b, ...(await this.counts(b.id)) })));
  }

  async getBatch(id: string) {
    const b = await this.prisma.intakeBatch.findUnique({ where: { id } });
    if (!b) throw new NotFoundException('Batch not found');
    return { ...b, ...(await this.counts(id)), ...this.aiStatus() };
  }

  async listRows(batchId: string, filter: RowFilter, q: string | undefined, page: number, limit: number) {
    const where: any = { batchId };
    switch (filter) {
      case 'pending': where.status = { in: ['PENDING', 'PROCESSING'] }; break;
      case 'ready': where.status = 'READY'; break;
      case 'needs_review': where.status = 'NEEDS_REVIEW'; break;
      case 'approved': where.status = 'APPROVED'; break;
      case 'rejected': where.status = 'REJECTED'; break;
      case 'failed': where.status = 'FAILED'; break;
      case 'duplicates': where.dupType = { in: ['IN_BATCH', 'EXISTING'] }; break;
      case 'other_seller': where.dupType = 'OTHER_SELLER'; break;
    }
    if (q?.trim()) {
      where.OR = [
        { name: { contains: q.trim(), mode: 'insensitive' } },
        { originalName: { contains: q.trim(), mode: 'insensitive' } },
        { sku: { contains: q.trim(), mode: 'insensitive' } },
      ];
    }
    const take = Math.min(Math.max(limit, 1), 200);
    const [rows, total] = await Promise.all([
      this.prisma.intakeRow.findMany({
        where,
        orderBy: { rowNumber: 'asc' },
        skip: (Math.max(page, 1) - 1) * take,
        take,
        select: {
          id: true, rowNumber: true, seller: true, sku: true, originalName: true, name: true, company: true,
          category1: true, category2: true, category3: true, composition: true, description: true,
          imageUrl: true, pageIntro: true, faq: true, directionsForUse: true, safetyAdvice: true, sideEffects: true,
          therapeuticClass: true, packSize: true, storageAndHandling: true, metaTitle: true, metaDescription: true, sourceUrl: true,
          status: true, reasons: true, dupType: true, dupOfRowNumber: true,
          dupOfProductId: true, dupDecision: true, aiStatus: true, attempts: true, lastError: true,
        },
      }),
      this.prisma.intakeRow.count({ where }),
    ]);

    // Show the live product a row collides with, side by side.
    const ids = [...new Set(rows.map((r) => r.dupOfProductId).filter(Boolean) as string[])];
    const live = ids.length
      ? await this.prisma.masterProduct.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, sku: true } })
      : [];
    const liveMap = new Map(live.map((p) => [p.id, p]));

    return {
      total,
      page: Math.max(page, 1),
      limit: take,
      rows: rows.map((r) => ({ ...r, dupOfProduct: r.dupOfProductId ? liveMap.get(r.dupOfProductId) ?? null : null })),
    };
  }

  // ─── Review actions ────────────────────────────────

  async updateRow(rowId: string, body: Record<string, any>) {
    const row = await this.prisma.intakeRow.findUnique({ where: { id: rowId } });
    if (!row) throw new NotFoundException('Row not found');

    const data: Record<string, any> = {};
    for (const f of EDITABLE) {
      if (body[f] !== undefined) data[f] = f === 'name' ? String(body[f] ?? '').replace(/\s+/g, ' ').trim() : cell(body[f]);
    }
    if (body.faq !== undefined) {
      const pairs = Array.isArray(body.faq)
        ? body.faq
            .map((f: any) => ({ question: String(f?.question ?? '').trim(), answer: String(f?.answer ?? '').trim() }))
            .filter((f: any) => f.question && f.answer)
            .slice(0, 12)
        : [];
      data.faq = pairs.length ? pairs : Prisma.DbNull;
    }
    if ('name' in data) {
      if (!data.name) throw new BadRequestException('The product name cannot be empty.');
      data.normalizedKey = normalizedKey(data.name);
    }

    switch (body.action as string | undefined) {
      case 'approve': {
        let merged: any = { ...row, ...data };
        // No SKU yet (e.g. a row that was held back as a possible duplicate):
        // give it the next free one rather than making the admin invent it.
        if (!merged.sku && merged.name) {
          const cleared = row.dupType === 'NONE' || row.dupType === 'OTHER_SELLER' || row.dupDecision === 'NOT_DUPLICATE';
          if (cleared) {
            await this.prisma.intakeRow.update({ where: { id: rowId }, data });
            await this.skus.assignSkus(row.batchId, rowId);
            const fresh = await this.prisma.intakeRow.findUnique({ where: { id: rowId } });
            merged = { ...fresh };
            for (const k of Object.keys(data)) delete (data as any)[k];
          }
        }
        if (!merged.name) throw new BadRequestException('A name is required.');
        const owner = await this.prisma.intakeBatch.findUnique({ where: { id: row.batchId }, select: { kind: true } });
        if (owner?.kind === DESCRIPTIONS_KIND && !String(merged.description ?? '').trim()) {
          throw new BadRequestException('There is no description to approve. Write one, or reject this row.');
        }
        if (!merged.sku) throw new BadRequestException('Add a SKU before approving - the catalogue upload needs one.');
        if ((row.dupType === 'IN_BATCH' || row.dupType === 'EXISTING') && row.dupDecision !== 'NOT_DUPLICATE') {
          throw new BadRequestException('This row is flagged as a duplicate. Mark it "Not a duplicate" or reject it first.');
        }
        data.status = 'APPROVED';
        break;
      }
      case 'reject': data.status = 'REJECTED'; break;
      case 'reopen': data.status = 'NEEDS_REVIEW'; break;
      case 'not_duplicate':
        data.dupDecision = 'NOT_DUPLICATE';
        // It was skipped as already on the website: now fill it in like any other.
        if (row.aiStatus === 'ON_SITE') {
          Object.assign(data, { status: 'PENDING', attempts: 0 });
          await this.prisma.intakeBatch.update({ where: { id: row.batchId }, data: { status: 'PROCESSING' } });
        }
        break;
      case 'confirm_duplicate': data.dupDecision = 'DUPLICATE'; data.status = 'REJECTED'; break;
      case undefined: break;
      default: throw new BadRequestException('Unknown action.');
    }
    if (Object.keys(data).length === 0) throw new BadRequestException('Nothing to change.');
    return this.prisma.intakeRow.update({ where: { id: rowId }, data });
  }

  /**
   * Approves rows a person has not touched but that need no attention: clean,
   * not a duplicate, with a SKU. The admin still presses the button.
   */
  /**
   * Approves rows with no flags. Rows whose only note is AI_WRITTEN (the AI
   * wrote medical wording) are included only when the admin says they have
   * checked a sample - otherwise they wait for a person.
   */
  async approveAllClean(batchId: string, includeAiWritten = false) {
    // Check duplicates and SKUs again first: the website or a row may have
    // changed since processing finished.
    await this.processor.detectDuplicates(batchId);
    await this.skus.assignSkus(batchId);
    const r = await this.prisma.intakeRow.updateMany({
      where: {
        batchId,
        status: 'READY',
        dupType: { in: ['NONE', 'OTHER_SELLER'] },
        sku: { not: null },
        ...(includeAiWritten
          ? { OR: [{ reasons: { isEmpty: true } }, { reasons: { equals: ['AI_WRITTEN'] } }] }
          : { reasons: { isEmpty: true } }),
      },
      data: { status: 'APPROVED' },
    });
    return { approved: r.count };
  }

  // ─── Batch control ─────────────────────────────────

  /** Give every eligible row without a SKU the next free one (gaps first). */
  assignSkus(batchId: string) {
    return this.skus.assignSkus(batchId);
  }

  async retryFailed(batchId: string) {
    const r = await this.prisma.intakeRow.updateMany({
      where: { batchId, status: 'FAILED' },
      data: { status: 'PENDING', attempts: 0, lastError: null },
    });
    if (r.count) await this.prisma.intakeBatch.update({ where: { id: batchId }, data: { status: 'PROCESSING', lastError: null } });
    return { retried: r.count };
  }

  async setRunning(batchId: string, running: boolean) {
    const b = await this.prisma.intakeBatch.findUnique({ where: { id: batchId } });
    if (!b) throw new NotFoundException('Batch not found');
    return this.prisma.intakeBatch.update({
      where: { id: batchId },
      data: running ? { status: 'PROCESSING', lastError: null } : { status: 'PAUSED' },
    });
  }

  /** Re-run duplicate checks after names were edited. */
  async recheckDuplicates(batchId: string) {
    await this.processor.detectDuplicates(batchId);
    return { ok: true };
  }

  async deleteBatch(batchId: string) {
    await this.prisma.intakeBatch.delete({ where: { id: batchId } }).catch(() => {
      throw new NotFoundException('Batch not found');
    });
    return { deleted: true };
  }

  // ─── Export ────────────────────────────────────────

  /** Approved rows only, in the exact layout of "Upload New" on the CSV page. */
  async exportApproved(batchId: string): Promise<string> {
    const owner = await this.prisma.intakeBatch.findUnique({ where: { id: batchId }, select: { kind: true } });
    if (owner?.kind === DESCRIPTIONS_KIND) {
      // The normal upload would also rewrite names and web addresses. Publishing
      // descriptions onto existing products gets its own, narrower step.
      throw new BadRequestException(
        'Descriptions for existing products cannot be exported yet. Publishing them to the website is a separate step that is not switched on.',
      );
    }
    // The first eight are the columns the existing importer has always read.
    // The rest are optional page-content columns it ignores if it does not know them.
    const header = [
      'SKU', 'Product name', 'Company', 'Main Category', 'Sub Category', 'Chemical Composition', 'Description', 'Image',
      'Therapeutic Class', 'Page Intro', 'FAQ', 'Directions for Use', 'Safety Advice', 'Side Effects', 'Pack Size',
      'Storage and Handling', 'Meta Title', 'Meta Description',
    ];
    const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [header.map(q).join(',')];
    let after = 0;
    for (;;) {
      const rows = await this.prisma.intakeRow.findMany({
        where: { batchId, status: 'APPROVED', rowNumber: { gt: after } },
        orderBy: { rowNumber: 'asc' },
        take: 5000,
      });
      if (!rows.length) break;
      after = rows[rows.length - 1].rowNumber;
      for (const r of rows) {
        lines.push(
          [
            r.sku, r.name, r.company, r.category1, r.category2, r.composition, r.description, r.imageUrl,
            r.therapeuticClass ?? r.category3, r.pageIntro, r.faq ? JSON.stringify(r.faq) : '',
            r.directionsForUse, r.safetyAdvice, r.sideEffects, r.packSize, r.storageAndHandling,
            r.metaTitle, r.metaDescription,
          ].map(q).join(','),
        );
      }
    }
    return '\uFEFF' + lines.join('\r\n');
  }
}
