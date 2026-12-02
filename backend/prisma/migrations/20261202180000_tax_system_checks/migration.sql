-- What the State Tax System said about each taxpayer, and the runs that read it. Additive; IF NOT EXISTS because the
-- confirmation service creates the same tables itself on first use.
CREATE TABLE IF NOT EXISTS "taxpayer_kirs_checks" (
    "taxpayerId" TEXT NOT NULL,
    "result" TEXT NOT NULL,
    "kirsStatus" TEXT,
    "kirsTaxpayerId" TEXT,
    "kirsTinEnc" TEXT,
    "runId" TEXT NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "taxpayer_kirs_checks_pkey" PRIMARY KEY ("taxpayerId")
);

CREATE INDEX IF NOT EXISTS "taxpayer_kirs_checks_result_idx" ON "taxpayer_kirs_checks"("result");

CREATE TABLE IF NOT EXISTS "tax_system_sync_runs" (
    "id" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "heartbeatAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "status" TEXT NOT NULL,
    "startedBy" TEXT,
    "asOf" TEXT,
    "expectedRecords" INTEGER,
    "recordsRead" INTEGER NOT NULL DEFAULT 0,
    "pagesRead" INTEGER NOT NULL DEFAULT 0,
    "summary" JSONB,
    "error" TEXT,

    CONSTRAINT "tax_system_sync_runs_pkey" PRIMARY KEY ("id")
);
