import bcrypt from "bcryptjs";

const COST = 12;

export function hashPassword(password: string): Promise<string> {
  if (password.length < 12) throw new Error("password must be at least 12 characters");
  return bcrypt.hash(password, COST);
}

export function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/** A valid bcrypt hash of a random string, compared against when the user does not exist (uniform timing). */
export const DUMMY_HASH = "$2b$12$zD/o.i/VehnHwC1XjPVVv.DaRk3IWl00wSQeeW1lmc87Se0XwjfLG";
