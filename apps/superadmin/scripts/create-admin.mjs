#!/usr/bin/env node
// Creates an admin user with a password and a fresh TOTP secret.
//
//   ADMIN_PASSWORD='...' node scripts/create-admin.mjs <email> <superadmin|support|finance>
//
// Needs DATABASE_URL and TOTP_ENCRYPTION_KEY. Prints the TOTP secret / otpauth URI ONCE so it
// can be added to an authenticator app; it is stored only encrypted.
import { createCipheriv, randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

const [email, role] = process.argv.slice(2);
const password = process.env.ADMIN_PASSWORD ?? "";
if (!email || !["superadmin", "support", "finance"].includes(role ?? "")) {
  console.error("usage: ADMIN_PASSWORD=... node scripts/create-admin.mjs <email> <superadmin|support|finance>");
  process.exit(1);
}
if (password.length < 12) {
  console.error("ADMIN_PASSWORD must be at least 12 characters");
  process.exit(1);
}
const key = Buffer.from(process.env.TOTP_ENCRYPTION_KEY ?? "", "base64");
if (key.length !== 32) {
  console.error("TOTP_ENCRYPTION_KEY must be base64 of 32 bytes");
  process.exit(1);
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
const secret = base32(randomBytes(20));
const iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", key, iv);
const ct = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
const sealed = ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");

const prisma = new PrismaClient();
try {
  const user = await prisma.adminUser.create({
    data: { email: email.toLowerCase(), passwordHash: await bcrypt.hash(password, 12), role, totpSecretEnc: sealed },
  });
  await prisma.adminAuditLog.create({ data: { adminUserId: null, action: "admin.create", targetType: "admin_user", targetId: user.id, details: { role } } });
  const label = encodeURIComponent(`Off Manual Admin:${email.toLowerCase()}`);
  console.log(`Created ${role} ${email.toLowerCase()}`);
  console.log("Add this to an authenticator app now (shown once):");
  console.log(`  secret: ${secret}`);
  console.log(`  otpauth://totp/${label}?secret=${secret}&issuer=Off%20Manual%20Admin&algorithm=SHA1&digits=6&period=30`);
} finally {
  await prisma.$disconnect();
}
