/**
 * Release manifest (IPM1) per docs/LICENSING_PROTOCOL.md.
 * The manifest describes the newest release on the channel that has not been rolled back.
 * If the newest release *was* rolled back, `rollback_to` names the version to go back to.
 */
import type { KeyObject } from "node:crypto";
import { signEnvelope, type JsonValue } from "../envelope";
import { rfc3339 } from "../ist";
import type { Artifact } from "../schemas";
import { compareSemver } from "./semver";

export interface ReleaseRecord {
  version: string;
  channel: "stable" | "beta";
  releasedAt: Date;
  minSupportedVersion: string;
  artifacts: Artifact[];
  notes: string;
  rolledBack: boolean;
}

export interface ManifestPayload {
  [key: string]: JsonValue;
  format: 1;
  key_id: string;
  channel: "stable" | "beta";
  version: string;
  released_at: string;
  min_supported_version: string;
  artifacts: { name: string; url: string; sha256: string; size: number }[];
  notes: string;
  rollback_to: string | null;
}

export function buildManifestPayload(releases: readonly ReleaseRecord[], channel: "stable" | "beta", keyId: string): ManifestPayload | null {
  const onChannel = releases.filter((r) => r.channel === channel).sort((a, b) => compareSemver(b.version, a.version));
  const newest = onChannel[0];
  const current = onChannel.find((r) => !r.rolledBack);
  if (!newest || !current) return null;
  return {
    format: 1,
    key_id: keyId,
    channel,
    version: current.version,
    released_at: rfc3339(current.releasedAt),
    min_supported_version: current.minSupportedVersion,
    artifacts: current.artifacts.map((a) => ({ name: a.name, url: a.url, sha256: a.sha256, size: a.size })),
    notes: current.notes,
    rollback_to: newest.rolledBack ? current.version : null,
  };
}

export function signManifest(payload: ManifestPayload, privateKey: KeyObject): string {
  return signEnvelope("IPM1", payload, privateKey);
}

/** Artifact URLs must be HTTPS on an allow-listed release host (RELEASE_ARTIFACT_HOSTS). */
export function artifactHostAllowed(url: string, allowedHosts: readonly string[]): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && allowedHosts.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export type ReleaseStatus = "live" | "superseded" | "rolled_back";

/**
 * Status of each release for the admin list, by the same rule as buildManifestPayload: on each channel the
 * highest version that is not rolled back is live (it is what the manifest serves); other releases that are not
 * rolled back are superseded.
 */
export function releaseStatuses<T extends Pick<ReleaseRecord, "version" | "channel" | "rolledBack">>(releases: readonly T[]): Map<T, ReleaseStatus> {
  const out = new Map<T, ReleaseStatus>();
  const live = new Map<string, T>();
  for (const r of releases) {
    if (r.rolledBack) continue;
    const cur = live.get(r.channel);
    if (!cur || compareSemver(r.version, cur.version) > 0) live.set(r.channel, r);
  }
  for (const r of releases) out.set(r, r.rolledBack ? "rolled_back" : live.get(r.channel) === r ? "live" : "superseded");
  return out;
}
