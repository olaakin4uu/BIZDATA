-- The Kano LGAs as the State Tax System numbers them, learned from its registry. Additive; IF NOT EXISTS because the
-- confirmation service creates the same table itself on first use.
CREATE TABLE IF NOT EXISTS "kirs_lgas" (
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "seenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kirs_lgas_pkey" PRIMARY KEY ("code")
);
