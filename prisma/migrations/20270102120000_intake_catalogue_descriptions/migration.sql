-- Additive only: two nullable/defaulted columns on the Catalogue Intake staging tables.
ALTER TABLE "intake_batches" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'NEW_PRODUCTS';
ALTER TABLE "intake_rows" ADD COLUMN "masterProductId" TEXT;
