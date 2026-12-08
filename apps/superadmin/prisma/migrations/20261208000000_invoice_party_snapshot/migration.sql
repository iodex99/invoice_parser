-- Snapshot the buyer's address and Off Manual's supplier details onto each tax invoice when it is issued, so an
-- issued invoice no longer changes when the firm edits its billing address or the configuration changes.
-- Generated with `prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma`,
-- then the backfill below was added by hand.

-- AlterTable
ALTER TABLE "Invoice" ADD COLUMN     "customerAddress" TEXT,
ADD COLUMN     "supplierAddress" TEXT,
ADD COLUMN     "supplierGstin" TEXT,
ADD COLUMN     "supplierName" TEXT;

-- Backfill: existing invoices take the firm's billing address as it is now (the best record available; it was
-- read live from the firm until this migration). Supplier columns stay NULL on existing invoices: the supplier
-- configuration at their issue time is not known, and the invoice page shows the current configuration for them.
UPDATE "Invoice" AS i
SET "customerAddress" = f."billingAddress"
FROM "Firm" AS f
WHERE f."id" = i."firmId" AND i."customerAddress" IS NULL;
