-- When the checkout callback was verified and when the latest failed attempt was reported, for the order
-- timeline on the pay page. Existing rows keep null: those times were not recorded.
ALTER TABLE "Payment" ADD COLUMN "authorizedAt" TIMESTAMP(3),
ADD COLUMN "failedAt" TIMESTAMP(3);
