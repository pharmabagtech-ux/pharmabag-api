import { Module } from '@nestjs/common';
import { CatalogueIntakeController } from './catalogue-intake.controller';
import { CatalogueIntakeService } from './catalogue-intake.service';
import { IntakeAiService } from './intake-ai.service';
import { IntakeProcessorService } from './intake-processor.service';
import { IntakeSkuService } from './intake-sku.service';

/**
 * OWNER'S RULE - NEVER RELAX: this module must never delete or modify anything
 * on the live website. Duplicates are removed only from the NEW list (the
 * intake_rows staging table), never from the live catalogue. It may only READ
 * live products. `catalogue-intake-safety.spec.ts` enforces this in CI.
 *
 * Self-contained: depends on nothing but the global Prisma and Config modules. */
@Module({
  controllers: [CatalogueIntakeController],
  providers: [CatalogueIntakeService, IntakeAiService, IntakeProcessorService, IntakeSkuService],
})
export class CatalogueIntakeModule {}
