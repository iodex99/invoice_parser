-- Plan kinds (recurring, one-time, free), licence terms without an end date, updates periods, setup fees and a
-- pending status for subscriptions that start with their first payment. Existing plans stay recurring and
-- existing subscriptions keep their dates.

-- CreateEnum
CREATE TYPE "PlanKind" AS ENUM ('recurring', 'one_time', 'free');

-- CreateEnum
CREATE TYPE "TermUnit" AS ENUM ('day', 'month', 'year');

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "PaymentPurpose" ADD VALUE 'purchase';
ALTER TYPE "PaymentPurpose" ADD VALUE 'updates_renewal';
ALTER TYPE "PaymentPurpose" ADD VALUE 'setup_fee';

-- AlterEnum
ALTER TYPE "SubscriptionStatus" ADD VALUE 'pending';

-- AlterTable
ALTER TABLE "IssuedToken" ALTER COLUMN "validUntil" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Plan" ADD COLUMN     "kind" "PlanKind" NOT NULL DEFAULT 'recurring',
ADD COLUMN     "oneTimeBaseFeePaise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "oneTimePerSeatPaise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "setupFeePaise" BIGINT NOT NULL DEFAULT 0,
ADD COLUMN     "termCount" INTEGER,
ADD COLUMN     "termUnit" "TermUnit" NOT NULL DEFAULT 'month',
ADD COLUMN     "updatesMonths" INTEGER,
ADD COLUMN     "updatesRenewalPaise" BIGINT;

-- AlterTable
ALTER TABLE "Subscription" ADD COLUMN     "customOneTimeBaseFeePaise" BIGINT,
ADD COLUMN     "customOneTimePerSeatPaise" BIGINT,
ADD COLUMN     "customSetupFeePaise" BIGINT,
ADD COLUMN     "setupFeePaidAt" TIMESTAMP(3),
ADD COLUMN     "updatesUntil" DATE,
ALTER COLUMN "currentPeriodEnd" DROP NOT NULL;

