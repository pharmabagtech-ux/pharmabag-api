-- Catalogue intake staging tables. Additive only: no existing table is touched.

-- CreateTable
CREATE TABLE "intake_batches" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'UPLOADED',
    "totalRows" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdById" TEXT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "intake_batches_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "intake_rows" (
    "id" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "rowNumber" INTEGER NOT NULL,
    "original" JSONB NOT NULL,
    "seller" TEXT,
    "sku" TEXT,
    "originalName" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "company" TEXT,
    "category1" TEXT,
    "category2" TEXT,
    "category3" TEXT,
    "composition" TEXT,
    "description" TEXT,
    "imageUrl" TEXT,
    "normalizedKey" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "reasons" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "dupType" TEXT NOT NULL DEFAULT 'NONE',
    "dupOfRowNumber" INTEGER,
    "dupOfProductId" TEXT,
    "dupDecision" TEXT,
    "aiStatus" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "intake_rows_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "intake_batches_createdAt_idx" ON "intake_batches"("createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "intake_rows_batchId_rowNumber_key" ON "intake_rows"("batchId", "rowNumber");

-- CreateIndex
CREATE INDEX "intake_rows_batchId_status_idx" ON "intake_rows"("batchId", "status");

-- CreateIndex
CREATE INDEX "intake_rows_batchId_normalizedKey_idx" ON "intake_rows"("batchId", "normalizedKey");

-- AddForeignKey
ALTER TABLE "intake_rows" ADD CONSTRAINT "intake_rows_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "intake_batches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
