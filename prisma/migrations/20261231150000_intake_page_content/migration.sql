-- Additive only: new nullable columns on the two Catalogue Intake staging tables.
ALTER TABLE "intake_batches" ADD COLUMN "generate" JSONB;

ALTER TABLE "intake_rows"
  ADD COLUMN "pageIntro" TEXT,
  ADD COLUMN "faq" JSONB,
  ADD COLUMN "directionsForUse" TEXT,
  ADD COLUMN "safetyAdvice" TEXT,
  ADD COLUMN "sideEffects" TEXT,
  ADD COLUMN "therapeuticClass" TEXT,
  ADD COLUMN "packSize" TEXT,
  ADD COLUMN "storageAndHandling" TEXT,
  ADD COLUMN "metaTitle" TEXT,
  ADD COLUMN "metaDescription" TEXT;
