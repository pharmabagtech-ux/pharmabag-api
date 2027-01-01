import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service';
import { ACTIVE_LISTING } from '../../../common/products/active-listing';
import { generatedProductFaqs } from './product-faqs.util';
import { RedirectsService } from '../../redirects/redirects.service';
import * as csvParserModule from 'csv-parser';
const csv = (csvParserModule as any).default || csvParserModule;
import { Readable } from 'stream';

@Injectable()
export class MasterProductsBulkService {
  private readonly logger = new Logger(MasterProductsBulkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redirectsService: RedirectsService,
  ) {}

  async processBulkCsv(buffer: Buffer, operation: 'NEW' | 'UPDATE' | 'DELETE'): Promise<any> {
    const results: any[] = [];
    const stream = Readable.from(buffer.toString());

    return new Promise((resolve, reject) => {
      stream
        .pipe(csv())
        .on('data', (data) => results.push(data))
        .on('end', async () => {
          try {
            const outcome = await this.executeBulkOperation(results, operation);
            resolve(outcome);
          } catch (error: any) {
            this.logger.error(`Bulk operation failed: ${error.message}`, error.stack);
            reject(new BadRequestException(error.message));
          }
        })
        .on('error', (error) => {
          reject(new BadRequestException(`Failed to parse CSV: ${error.message}`));
        });
    });
  }

  private chunkArray<T>(array: T[], size: number): T[][] {
    if (!array || array.length === 0) return [];
    return Array.from({ length: Math.ceil(array.length / size) }, (_, i) =>
      array.slice(i * size, i * size + size),
    );
  }

  private static readonly OPTIONAL_TEXT_COLUMNS: Array<[string, string]> = [
    ['Page Intro', 'pageIntro'],
    ['Directions for Use', 'directionsForUse'],
    ['Safety Advice', 'safetyAdvice'],
    ['Side Effects', 'sideEffects'],
    ['Therapeutic Class', 'therapeuticClass'],
    ['Pack Size', 'packSize'],
    ['Storage and Handling', 'storageAndHandling'],
    ['Meta Title', 'metaTitle'],
    ['Meta Description', 'metaDescription'],
  ];

  /** Page-content fields present in this row; blank or malformed cells are skipped. */
  private optionalPageContent(row: Record<string, any>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [column, field] of MasterProductsBulkService.OPTIONAL_TEXT_COLUMNS) {
      const v = typeof row[column] === 'string' ? row[column].trim() : '';
      if (v) out[field] = v;
    }
    const rawFaq = typeof row['FAQ'] === 'string' ? row['FAQ'].trim() : '';
    if (rawFaq) {
      try {
        const parsed = JSON.parse(rawFaq);
        const pairs = Array.isArray(parsed)
          ? parsed
              .map((f: any) => ({ question: String(f?.question ?? '').trim(), answer: String(f?.answer ?? '').trim() }))
              .filter((f) => f.question && f.answer)
          : [];
        if (pairs.length) out.faq = pairs;
      } catch {
        this.logger.warn('Ignored an FAQ cell that was not valid JSON');
      }
    }
    return out;
  }

  private async executeBulkOperation(rows: any[], operation: 'NEW' | 'UPDATE' | 'DELETE') {
    let successCount = 0;
    let failCount = 0;
    const errors: string[] = [];

    const skusToDelete: string[] = [];
    const newOrUpdateRows: any[] = [];

    for (const [index, row] of rows.entries()) {
      const sku = row['SKU']?.trim();
      if (!sku) {
        failCount++;
        errors.push(`Row ${index + 2}: SKU is missing`);
        continue;
      }

      if (operation === 'DELETE') {
        skusToDelete.push(sku);
      } else {
        newOrUpdateRows.push({ ...row, originalIndex: index });
      }
    }

    if (operation === 'DELETE' && skusToDelete.length > 0) {
      const skuChunks = this.chunkArray(skusToDelete, 1000);
      for (const chunk of skuChunks) {
        const result = await this.prisma.masterProduct.deleteMany({
          where: { sku: { in: chunk } }
        });
        successCount += result.count;
      }
      failCount += (skusToDelete.length - successCount);
      return { successCount, failCount, errors };
    }

    if (newOrUpdateRows.length === 0) return { successCount, failCount, errors };

    // 1. Collect unique names
    const companyNames = new Set<string>();
    const chemCompNames = new Set<string>();
    const categoryNames = new Set<string>();
    const subCategoryData = new Map<string, { name: string; categoryName: string }>();

    for (const row of newOrUpdateRows) {
      if (row['Company']) companyNames.add(row['Company'].trim());
      if (row['Chemical Composition']) chemCompNames.add(row['Chemical Composition'].trim());
      if (row['Main Category']) categoryNames.add(row['Main Category'].trim());
      if (row['Sub Category'] && row['Main Category']) {
        const mainCat = row['Main Category'].trim();
        const subCat = row['Sub Category'].trim();
        subCategoryData.set(`${mainCat}-${subCat}`, {
          name: subCat,
          categoryName: mainCat
        });
      }
    }

    // 2. Bulk Insert Companies in Chunks
    let companyMap = new Map<string, string>();
    if (companyNames.size > 0) {
      const compArray = Array.from(companyNames);
      for (const chunk of this.chunkArray(compArray, 1000)) {
        await this.prisma.company.createMany({
          data: chunk.map(name => ({ name })),
          skipDuplicates: true,
        });
      }
      const allCompanies: { id: string; name: string }[] = [];
      for (const chunk of this.chunkArray(compArray, 1000)) {
        const batch = await this.prisma.company.findMany({ where: { name: { in: chunk } } });
        allCompanies.push(...batch);
      }
      companyMap = new Map(allCompanies.map(c => [c.name, c.id]));
    }

    // 3. Bulk Insert ChemComps in Chunks
    let chemMap = new Map<string, string>();
    if (chemCompNames.size > 0) {
      const chemArray = Array.from(chemCompNames);
      for (const chunk of this.chunkArray(chemArray, 1000)) {
        await this.prisma.chemicalComposition.createMany({
          data: chunk.map(name => ({ name })),
          skipDuplicates: true,
        });
      }
      const allChems: { id: string; name: string }[] = [];
      for (const chunk of this.chunkArray(chemArray, 1000)) {
        const batch = await this.prisma.chemicalComposition.findMany({ where: { name: { in: chunk } } });
        allChems.push(...batch);
      }
      chemMap = new Map(allChems.map(c => [c.name, c.id]));
    }

    // 4. Look up Categories — NEVER create them.
    //
    // This used to `createMany` whatever the sheet said, so one typo in one
    // cell minted a real category, which immediately gets its own landing
    // page, FAQ block and categories.xml entry with nothing gating it.
    // Categories are made deliberately in Admin → Categories; a row naming one
    // that does not exist is skipped and reported by the mapping check below.
    let catMap = new Map<string, string>();
    if (categoryNames.size > 0) {
      const catArray = Array.from(categoryNames);
      const allCats: { id: string; name: string }[] = [];
      for (const chunk of this.chunkArray(catArray, 1000)) {
        const batch = await this.prisma.category.findMany({ where: { name: { in: chunk } } });
        allCats.push(...batch);
      }
      catMap = new Map(allCats.map(c => [c.name, c.id]));
    }

    // 5. Look up SubCategories — likewise never created here.
    const subCatNames = Array.from(new Set(Array.from(subCategoryData.values()).map(s => s.name)));
    const allSubCats: { id: string; name: string; categoryId: string }[] = [];
    for (const chunk of this.chunkArray(subCatNames, 1000)) {
      const batch = await this.prisma.subCategory.findMany({ where: { name: { in: chunk } } });
      allSubCats.push(...batch);
    }
    const subCatMap = new Map(allSubCats.map(c => [`${c.categoryId}-${c.name}`, c.id]));

    // 6. Bulk Prepare Master Products
    const skuList = newOrUpdateRows.map(r => r['SKU'].trim());
    // `slug` is captured so slug REWRITES can be detected after the update —
    // the pre-update slug is each product's live URL, and losing it silently
    // is how a bulk upload orphans thousands of indexed pages.
    const existingProducts: { sku: string | null; id: string; slug: string | null }[] = [];
    for (const chunk of this.chunkArray(skuList, 1000)) {
      const batch = await this.prisma.masterProduct.findMany({
        where: { sku: { in: chunk } },
        select: { sku: true, id: true, slug: true }
      });
      existingProducts.push(...batch);
    }
    const existingSkus = new Set(existingProducts.map(p => p.sku));
    const oldSlugBySku = new Map(
      existingProducts.filter(p => p.sku && p.slug).map(p => [p.sku as string, p.slug as string]),
    );

    const toInsert: any[] = [];
    const toUpdate: any[] = [];
    const rowImages = new Map<string, string>(); // sku -> imageUrl

    for (const row of newOrUpdateRows) {
      const sku = row['SKU'].trim();
      const productName = row['Product name']?.trim();
      if (!productName) {
        errors.push(`Row ${row.originalIndex + 2}: missing Product name`);
        failCount++;
        continue;
      }
      const catName = row['Main Category']?.trim();
      const subCatName = row['Sub Category']?.trim();

      if (!catName || !subCatName) {
        errors.push(`Row ${row.originalIndex + 2}: missing Main Category or Sub Category in CSV`);
        failCount++;
        continue;
      }

      const categoryId = catMap.get(catName);
      const subCategoryId = subCatMap.get(`${categoryId}-${subCatName}`);

      if (!categoryId || !subCategoryId) {
        // Actionable, because the fix is a specific click: the uploader no
        // longer invents the missing category on the operator's behalf.
        const missing = !categoryId
          ? `Category '${catName}' does not exist`
          : `Sub-category '${subCatName}' does not exist under '${catName}'`;
        errors.push(
          `Row ${row.originalIndex + 2}: ${missing} — create it in Admin → Categories, then re-upload this row`,
        );
        failCount++;
        continue;
      }

      const companyName = row['Company']?.trim();
      const chemCompName = row['Chemical Composition']?.trim();

      const productData = {
        sku: sku,
        name: productName,
        slug: this.generateUniqueSlug(productName, sku),
        description: row['Description']?.trim() || null,
        categoryId: categoryId,
        subCategoryId: subCategoryId,
        companyId: companyName ? companyMap.get(companyName) || null : null,
        chemicalCompositionId: chemCompName ? chemMap.get(chemCompName) || null : null,
        manufacturer: companyName || null,
        chemicalComposition: chemCompName || null,
      };

      // Optional page-content columns (Catalogue Intake export). A column that
      // is absent or blank changes nothing, so every existing sheet behaves
      // exactly as before. They are applied to NEW products only: an update
      // never overwrites page content an editor wrote by hand.
      Object.assign(productData, this.optionalPageContent(row));

      if (row['Image']?.trim()) {
        rowImages.set(sku, row['Image'].trim());
      }

      if (existingSkus.has(sku)) {
        if (operation === 'NEW') {
          errors.push(`Row ${row.originalIndex + 2}: SKU ${sku} already exists`);
          failCount++;
        } else {
          toUpdate.push(productData);
        }
      } else {
        toInsert.push(productData);
      }
    }

    if (toInsert.length > 0) {
      for (const chunk of this.chunkArray(toInsert, 500)) {
        const result = await this.prisma.masterProduct.createMany({
          data: chunk,
          skipDuplicates: true
        });
        successCount += result.count;
      }
    }

    let redirectsCreated = 0;
    if (toUpdate.length > 0) {
      const updateResult = await this.bulkUpdateMasterProducts(toUpdate);
      successCount += updateResult.updatedCount;
      if (updateResult.errors.length > 0) {
        errors.push(...updateResult.errors);
        failCount += updateResult.errors.length;
      }

      // Every slug this upload rewrote leaves an indexed URL behind. A 301
      // preserves that page's equity; without it the old URL now returns a
      // real 404 (soft-404s were eliminated 2026-08-29) and Google drops it.
      const renamePairs = toUpdate
        .map((p) => ({ oldSlug: oldSlugBySku.get(p.sku) ?? '', newSlug: p.slug as string }))
        .filter((pair) => pair.oldSlug && pair.newSlug && pair.oldSlug !== pair.newSlug);
      if (renamePairs.length > 0) {
        // Redirects are an SEO enhancement; the upload is the client's data
        // pipeline. The pipeline must never fail because of them.
        try {
          redirectsCreated = await this.redirectsService.createFromRename(renamePairs);
          this.logger.log(`Created ${redirectsCreated} redirect(s) for renamed product URLs`);
        } catch (error) {
          this.logger.error(`Rename-redirect creation failed (upload unaffected): ${String(error)}`);
        }
      }

      // The SKU is the anchor: a correction made against a SKU in the sheet has
      // to reach every seller listing on that SKU, otherwise the catalogue and
      // the sellers disagree about what the product is called.
      const propagated = await this.propagateToSellerListings(
        toUpdate.map((p) => p.sku),
      );
      if (propagated.renamed > 0) {
        this.logger.log(
          `Propagated catalogue names to ${propagated.renamed} seller listing(s)`,
        );
      }
      // Surface drastic renames. A spelling fix and "this SKU is now a
      // different drug" are indistinguishable to the mechanism, and the second
      // silently relabels a seller's physical stock.
      for (const w of propagated.suspicious) {
        errors.push(
          `WARNING: SKU ${w.sku} renamed a seller listing from "${w.before}" to "${w.after}" — verify this is the same product`,
        );
      }
    }

    // 7. Bulk Images
    if (rowImages.size > 0) {
      const imageSkus = Array.from(rowImages.keys());
      const insertedProducts: { id: string; sku: string | null }[] = [];
      for (const chunk of this.chunkArray(imageSkus, 1000)) {
        const batch = await this.prisma.masterProduct.findMany({
          where: { sku: { in: chunk } },
          select: { id: true, sku: true }
        });
        insertedProducts.push(...batch);
      }

      const imagesToInsert: any[] = [];
      for (const product of insertedProducts) {
        if (product.sku && rowImages.has(product.sku)) {
          imagesToInsert.push({
            masterProductId: product.id,
            url: rowImages.get(product.sku)!
          });
        }
      }

      if (imagesToInsert.length > 0) {
        for (const chunk of this.chunkArray(imagesToInsert, 500)) {
          await this.prisma.masterProductImage.createMany({
            data: chunk,
            skipDuplicates: true
          });
        }
      }
    }

    return { successCount, failCount, errors, redirectsCreated };
  }

  /**
   * Push catalogue names down onto the seller listings that sit on those SKUs.
   *
   * The SKU is the anchor for a product's identity, so correcting a name in the
   * sheet has to reach the sellers too — otherwise the catalogue says one thing
   * and every seller listing keeps the old spelling.
   *
   * Listings are matched through masterProductId (the real relation) rather than
   * products.sku, so a listing whose own SKU has drifted is still updated.
   */
  private async propagateToSellerListings(
    skus: string[],
  ): Promise<{ renamed: number; suspicious: { sku: string; before: string; after: string }[] }> {
    let renamed = 0;
    const suspicious: { sku: string; before: string; after: string }[] = [];

    for (const chunk of this.chunkArray(skus, 500)) {
      // Look first so we can report what changed, and judge whether each rename
      // is a spelling correction or a different product altogether.
      const pending = await this.prisma.$queryRaw<
        { sku: string; before: string; after: string }[]
      >`
        SELECT m.sku, p.name AS before, m.name AS after
        FROM products p
        JOIN master_products m ON m.id = p."masterProductId"
        WHERE m.sku = ANY(${chunk})
          AND p."deletedAt" IS NULL
          AND p.name IS DISTINCT FROM m.name
      `;

      for (const row of pending) {
        if (!this.looksLikeSameProduct(row.before, row.after)) {
          suspicious.push(row);
        }
      }

      // slug mirrors generateSlug() in ProductsService. Deliberately written
      // without backslash escapes: inside a JS template literal '\s' collapses
      // to 's', which would make the regex replace the letter s.
      const affected = await this.prisma.$executeRaw`
        UPDATE products p
           SET name = m.name,
               slug = regexp_replace(
                        regexp_replace(lower(btrim(m.name)), '[^a-z0-9]+', '-', 'g'),
                      '(^-|-$)', '', 'g'),
               manufacturer = coalesce(m.manufacturer, p.manufacturer),
               "chemicalComposition" = coalesce(m."chemicalComposition", p."chemicalComposition"),
               "companyId" = coalesce(m."companyId", p."companyId"),
               "chemicalCompositionId" = coalesce(m."chemicalCompositionId", p."chemicalCompositionId"),
               "updatedAt" = now()
        FROM master_products m
        WHERE p."masterProductId" = m.id
          AND m.sku = ANY(${chunk})
          AND p."deletedAt" IS NULL
          AND p.name IS DISTINCT FROM m.name
      `;
      renamed += Number(affected);
    }

    return { renamed, suspicious };
  }

  /**
   * Is `after` plausibly a corrected spelling of `before`, rather than a
   * different product? Used only to warn — the rename still goes through.
   */
  private looksLikeSameProduct(before: string, after: string): boolean {
    // Dosage forms, pack words and units appear in almost every product name,
    // so they carry no identity: "AB Flo SR Tablet" and "Irex Tablet" share
    // "tablet" and are entirely different drugs. Only brand words are compared.
    const NOISE = new Set([
      'tablet', 'tablets', 'tab', 'tabs', 'capsule', 'capsules', 'cap', 'caps',
      'transcaps', 'syrup', 'suspension', 'solution', 'injection', 'inj',
      'cream', 'ointment', 'gel', 'lotion', 'drops', 'drop', 'respule',
      'respules', 'sachet', 'powder', 'soap', 'shampoo', 'inhaler', 'rotacap',
      'lozenges', 'paste', 'vial', 'vials', 'pfs', 'kit', 'oral',
      'mg', 'ml', 'gm', 'gms', 'mcg', 'iu', 'sr', 'xr', 'cr', 'ds',
    ]);

    const brandTokens = (s: string) =>
      new Set(
        (s || '')
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          // drop single characters, pure numbers, dose strings like "200mg"
          .filter(
            (t) =>
              t.length > 1 && !NOISE.has(t) && !/^\d+[a-z]*$/.test(t),
          ),
      );

    const a = brandTokens(before);
    const b = brandTokens(after);
    // Nothing identifying left on either side — report it rather than assume.
    if (a.size === 0 || b.size === 0) return false;

    let shared = 0;
    for (const t of a) if (b.has(t)) shared++;
    return shared / Math.min(a.size, b.size) >= 0.5;
  }

  private async bulkUpdateMasterProducts(toUpdate: any[]): Promise<{ updatedCount: number; errors: string[] }> {
    let updatedCount = 0;
    const errors: string[] = [];
    const chunks = this.chunkArray(toUpdate, 500);

    for (const chunk of chunks) {
      try {
        const valuePlaceholders: string[] = [];
        const params: any[] = [];
        let paramIdx = 1;

        for (const p of chunk) {
          valuePlaceholders.push(
            `($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4}, $${paramIdx + 5}, $${paramIdx + 6}, $${paramIdx + 7}, $${paramIdx + 8}, $${paramIdx + 9})`
          );
          params.push(
            p.sku,
            p.name,
            p.slug,
            p.description || null,
            p.categoryId,
            p.subCategoryId,
            p.companyId || null,
            p.chemicalCompositionId || null,
            p.manufacturer || null,
            p.chemicalComposition || null
          );
          paramIdx += 10;
        }

        const sql = `
          UPDATE "master_products" AS m
          SET
            "name" = v.name,
            "slug" = v.slug,
            "description" = v.description,
            "categoryId" = v.categoryId,
            "subCategoryId" = v.subCategoryId,
            "companyId" = v.companyId,
            "chemicalCompositionId" = v.chemicalCompositionId,
            "manufacturer" = v.manufacturer,
            "chemicalComposition" = v.chemicalComposition,
            "updatedAt" = NOW()
          FROM (VALUES ${valuePlaceholders.join(', ')}) AS v(
            sku, name, slug, description, categoryId, subCategoryId, companyId, chemicalCompositionId, manufacturer, chemicalComposition
          )
          WHERE m.sku = v.sku;
        `;

        const affected = await this.prisma.$executeRawUnsafe(sql, ...params);
        updatedCount += Number(affected);
      } catch (err: any) {
        this.logger.warn(`Bulk raw SQL update chunk failed, falling back to individual updates: ${err.message}`);
        for (const item of chunk) {
          try {
            await this.prisma.masterProduct.update({
              where: { sku: item.sku },
              data: item,
            });
            updatedCount++;
          } catch (e: any) {
            errors.push(`Failed to update SKU ${item.sku}: ${e.message}`);
          }
        }
      }
    }

    return { updatedCount, errors };
  }

  /**
   * Whole catalogue as CSV (same columns the importer reads, so an export can
   * be edited and uploaded back through "Update Existing").
   *
   * Read in id-ordered pages rather than one findMany: the catalogue is ~27k
   * rows with four joins each, and loading it in one go was slow enough to hit
   * the admin app's request timeout. A UTF-8 BOM is prepended so Excel opens
   * names such as "µ" / "®" correctly (the importer's csv-parser strips it).
   */
  async exportToCsv(): Promise<string> {
    const PAGE = 2000;
    // The eight importer columns, then the page-content columns, named and
    // ordered exactly like the Catalogue Intake export.
    const header = [
      'SKU', 'Product name', 'Company', 'Main Category', 'Sub Category', 'Chemical Composition', 'Description', 'Image',
      'Therapeutic Class', 'Page Intro', 'FAQ', 'Directions for Use', 'Safety Advice', 'Side Effects', 'Pack Size',
      'Storage and Handling', 'Meta Title', 'Meta Description',
    ];
    const quote = (field: unknown) => `"${String(field ?? '').replace(/"/g, '""')}"`;

    const lines: string[] = [header.map(quote).join(',')];
    let cursor: string | undefined;

    for (;;) {
      const products = await this.prisma.masterProduct.findMany({
        where: { deletedAt: null },
        orderBy: { id: 'asc' },
        take: PAGE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        include: {
          company: { select: { name: true } },
          category: { select: { name: true } },
          subCategory: { select: { name: true } },
          chemicalCompositionRef: { select: { name: true } },
          images: { take: 1, select: { url: true } },
          // Seller offers, for the price and minimum-order FAQs the page shows.
          products: {
            where: ACTIVE_LISTING,
            select: { mrp: true, gstPercent: true, discountType: true, discountMeta: true, minimumOrderQuantity: true },
          },
        },
      });
      if (products.length === 0) break;

      for (const p of products) {
        lines.push(
          [
            p.sku,
            p.name,
            p.company?.name || p.manufacturer,
            p.category?.name,
            p.subCategory?.name,
            p.chemicalCompositionRef?.name || p.chemicalComposition,
            p.description,
            p.images?.[0]?.url,
            p.therapeuticClass,
            p.pageIntro,
            // Saved FAQs, or else the ones the product page generates.
            JSON.stringify(Array.isArray(p.faq) && p.faq.length ? p.faq : generatedProductFaqs(p)),
            p.directionsForUse,
            p.safetyAdvice,
            p.sideEffects,
            p.packSize,
            p.storageAndHandling,
            p.metaTitle,
            p.metaDescription,
          ].map(quote).join(','),
        );
      }

      cursor = products[products.length - 1].id;
      if (products.length < PAGE) break;
    }

    return '\uFEFF' + lines.join('\r\n');
  }

  private slugify(text: string): string {
    if (!text) return '';
    return text.toString().toLowerCase()
      .replace(/\s+/g, '-')           // Replace spaces with -
      .replace(/[^\w\-]+/g, '')       // Remove all non-word chars
      .replace(/\-\-+/g, '-')         // Replace multiple - with single -
      .replace(/^-+/, '')             // Trim - from start of text
      .replace(/-+$/, '');            // Trim - from end of text
  }

  private generateUniqueSlug(productName: string, sku: string): string {
    const baseSlug = this.slugify(productName);
    const skuSlug = this.slugify(sku);
    return baseSlug ? `${baseSlug}-${skuSlug}` : skuSlug;
  }

  async activateAll(): Promise<{ count: number }> {
    const result = await this.prisma.masterProduct.updateMany({
      where: { isActive: false, deletedAt: null },
      data: { isActive: true },
    });
    return { count: result.count };
  }
}
