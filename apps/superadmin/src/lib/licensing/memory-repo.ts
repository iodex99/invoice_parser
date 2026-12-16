/** In-memory LicensingRepo for unit tests and local experiments (single process, no persistence). */
import type { IssuedTokenRecord, LicenseRecord, LicensingRepo } from "./service";

export interface MemoryInstallation {
  installationId: string;
  licenseId: string | null;
  appVersion: string;
  lastSeenAt: Date;
  seatsInUsePeak: number;
  seatsInUseMax: number;
}

export class MemoryLicensingRepo implements LicensingRepo {
  readonly licenses = new Map<string, Omit<LicenseRecord, "boundInstallationId"> & { keyHash: string }>();
  readonly installations = new Map<string, MemoryInstallation>();
  readonly issued: IssuedTokenRecord[] = [];
  /** The current stable release the refresh checks against (set by tests). */
  stableRelease: { version: string; minSupportedVersion: string; releasedAt: Date } | null = null;

  addLicense(rec: Omit<LicenseRecord, "boundInstallationId"> & { keyHash: string }): void {
    this.licenses.set(rec.id, rec);
  }

  private boundTo(licenseId: string): string | null {
    for (const inst of this.installations.values()) if (inst.licenseId === licenseId) return inst.installationId;
    return null;
  }

  private view(id: string): LicenseRecord | null {
    const rec = this.licenses.get(id);
    if (!rec) return null;
    const { keyHash: _keyHash, ...rest } = rec;
    return { ...rest, boundInstallationId: this.boundTo(id) };
  }

  async findLicenseByKeyHash(keyHash: string): Promise<LicenseRecord | null> {
    for (const rec of this.licenses.values()) if (rec.keyHash === keyHash) return this.view(rec.id);
    return null;
  }

  async findLicenseById(licenseId: string): Promise<LicenseRecord | null> {
    return this.view(licenseId);
  }

  async bindInstallation(licenseId: string, installationId: string, appVersion: string, now: Date): Promise<"ok" | "conflict"> {
    const current = this.boundTo(licenseId);
    if (current !== null && current !== installationId) return "conflict";
    const inst = this.installations.get(installationId);
    if (inst) {
      inst.licenseId = licenseId;
      inst.appVersion = appVersion;
      inst.lastSeenAt = now;
    } else {
      this.installations.set(installationId, { installationId, licenseId, appVersion, lastSeenAt: now, seatsInUsePeak: 0, seatsInUseMax: 0 });
    }
    return "ok";
  }

  async recordRefresh(installationId: string, appVersion: string, seatsInUse: number, now: Date): Promise<void> {
    const inst = this.installations.get(installationId);
    if (!inst) return;
    inst.appVersion = appVersion;
    inst.lastSeenAt = now;
    inst.seatsInUsePeak = seatsInUse;
    inst.seatsInUseMax = Math.max(inst.seatsInUseMax, seatsInUse);
  }

  async recordIssuedToken(token: IssuedTokenRecord): Promise<void> {
    this.issued.push(token);
  }

  async currentStableRelease(): Promise<{ version: string; minSupportedVersion: string; releasedAt: Date } | null> {
    return this.stableRelease;
  }
}
