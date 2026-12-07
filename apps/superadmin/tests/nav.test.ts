import { describe, expect, it } from "vitest";
import { isActive } from "@/lib/nav";

describe("isActive", () => {
  it("matches the dashboard only on /admin itself", () => {
    expect(isActive("/admin", "/admin")).toBe(true);
    expect(isActive("/admin/", "/admin")).toBe(true);
    expect(isActive("/admin/firms", "/admin")).toBe(false);
  });
  it("matches a section and its sub-pages", () => {
    expect(isActive("/admin/firms", "/admin/firms")).toBe(true);
    expect(isActive("/admin/firms/abc123", "/admin/firms")).toBe(true);
  });
  it("does not match a section that only shares a prefix", () => {
    expect(isActive("/admin/firmsx", "/admin/firms")).toBe(false);
    expect(isActive("/admin/plans", "/admin/payments")).toBe(false);
  });
});
