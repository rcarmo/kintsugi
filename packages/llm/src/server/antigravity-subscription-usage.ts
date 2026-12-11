import { Type, type Static } from "typebox";
import { antigravityCloudCodeBaseUrl, antigravityCloudCodeHeaders } from "./antigravity-oauth.ts";
import { fetchSubscriptionUsageJson, subscriptionUsageMessages, type Fetcher, type SubscriptionUsage } from "./subscription-usage.ts";

const loadCodeAssistSchema = Type.Object({
  cloudaicompanionProject: Type.Optional(Type.String({ minLength: 1 })),
  currentTier: Type.Optional(Type.Object({
    id: Type.Optional(Type.String()),
    name: Type.Optional(Type.String()),
  })),
});

const quotaBucketSchema = Type.Object({
  bucketId: Type.Optional(Type.String()),
  window: Type.String({ minLength: 1 }),
  remainingFraction: Type.Number({ minimum: 0, maximum: 1 }),
  resetTime: Type.Optional(Type.String()),
});

const quotaGroupSchema = Type.Object({
  displayName: Type.String({ minLength: 1 }),
  buckets: Type.Optional(Type.Array(quotaBucketSchema)),
});

const quotaSummarySchema = Type.Object({
  groups: Type.Optional(Type.Array(quotaGroupSchema)),
});

function parseWindowDurationSeconds(window: string): number | null {
  const normalized = window.trim().toLowerCase();
  if (normalized === "daily") return 86_400;
  if (normalized === "weekly") return 7 * 86_400;
  const match = normalized.match(/^(\d+)([hdw])$/);
  if (!match) return null;
  const count = Number(match[1]);
  if (!Number.isFinite(count) || count <= 0) return null;
  const unit = match[2] === "h" ? 3_600 : match[2] === "d" ? 86_400 : 7 * 86_400;
  return count * unit;
}

function parseResetTime(resetTime: string | undefined): string | null {
  if (!resetTime) return null;
  const parsed = new Date(resetTime);
  if (!Number.isFinite(parsed.getTime()) || parsed.getTime() <= 0) return null;
  return parsed.toISOString();
}

export async function fetchAntigravitySubscriptionUsage(accessToken: string, fetcher: Fetcher = fetch): Promise<SubscriptionUsage> {
  const messages = subscriptionUsageMessages("Antigravity");
  const headers = antigravityCloudCodeHeaders(accessToken);
  const codeAssist = await fetchSubscriptionUsageJson(
    `${antigravityCloudCodeBaseUrl}/v1internal:loadCodeAssist`,
    { method: "POST", headers, body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }) },
    loadCodeAssistSchema,
    messages,
    fetcher,
  );
  const project = codeAssist.cloudaicompanionProject;
  const summary = await fetchSubscriptionUsageJson(
    `${antigravityCloudCodeBaseUrl}/v1internal:retrieveUserQuotaSummary`,
    { method: "POST", headers, body: JSON.stringify(project ? { project } : {}) },
    quotaSummarySchema,
    messages,
    fetcher,
  );
  return normalizeAntigravityUsage(summary, codeAssist.currentTier?.name ?? codeAssist.currentTier?.id ?? null);
}

function normalizeAntigravityUsage(summary: Static<typeof quotaSummarySchema>, plan: string | null): SubscriptionUsage {
  const groups = summary.groups ?? [];
  const windows: SubscriptionUsage["windows"] = [];
  for (const [groupIndex, group] of groups.entries()) {
    const primary = groupIndex === 0 && /^gemini/i.test(group.displayName);
    const parsedBuckets = (group.buckets ?? []).flatMap((bucket) => {
      const durationSeconds = parseWindowDurationSeconds(bucket.window);
      if (durationSeconds === null) return [];
      return [{
        bucket,
        durationSeconds,
        usedPercent: Math.round((1 - bucket.remainingFraction) * 1000) / 10,
        resetsAt: parseResetTime(bucket.resetTime),
        limitReached: bucket.remainingFraction <= 0,
      }];
    }).sort((a, b) => a.durationSeconds - b.durationSeconds);

    for (const [bucketIndex, entry] of parsedBuckets.entries()) {
      const window: SubscriptionUsage["windows"][number] = {
        limitName: group.displayName,
        meteredFeature: primary ? null : (entry.bucket.bucketId ?? group.displayName.toLowerCase()),
        kind: bucketIndex === 0 ? "primary" : "secondary",
        usedPercent: entry.usedPercent,
        durationSeconds: entry.durationSeconds,
        resetsAt: entry.resetsAt,
      };
      if (entry.limitReached) window.limitReached = true;
      windows.push(window);
    }
  }
  const allExhausted = windows.length > 0 && windows.every((window) => window.limitReached);
  return {
    plan,
    checkedAt: new Date().toISOString(),
    allowed: windows.length ? !allExhausted : null,
    limitReached: windows.length ? allExhausted : null,
    windows,
  };
}
