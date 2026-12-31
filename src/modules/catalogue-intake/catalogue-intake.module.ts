import { Module } from '@nestjs/common';
import { CatalogueIntakeController } from './catalogue-intake.controller';
import { CatalogueIntakeService } from './catalogue-intake.service';
import { IntakeAiService } from './intake-ai.service';
import { IntakeProcessorService } from './intake-processor.service';

/** Self-contained: depends on nothing but the global Prisma and Config modules. */
@Module({
  controllers: [CatalogueIntakeController],
  providers: [CatalogueIntakeService, IntakeAiService, IntakeProcessorService],
})
export class CatalogueIntakeModule {}
