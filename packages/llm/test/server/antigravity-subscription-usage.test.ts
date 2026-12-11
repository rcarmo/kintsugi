import { expect, test } from "bun:test";
import { fetchAntigravitySubscriptionUsage } from "../../src/server/antigravity-subscription-usage.ts";
import { SubscriptionUsageError } from "../../src/server/subscription-usage.ts";

test("normalizes Antigravity quota groups into sorted subscription windows", async () => {
  const calls: Array<{ url: string; body: unknown; userAgent: string | null; auth: string | null }> = [];
  const usage = await fetchAntigravitySubscriptionUsage("ya29.token", async (url, init) => {
    const headers = new Headers(init.headers);
    calls.push({
      url,
      body: JSON.parse(String(init.body)),
      userAgent: headers.get("user-agent"),
      auth: headers.get("authorization"),
    });
    if (url.endsWith(":loadCodeAssist")) {
      return Response.json({
        cloudaicompanionProject: "aicode-consumers",
        currentTier: { id: "free-tier", name: "Antigravity" },
      });
    }
    return Response.json({
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.881, resetTime: "2026-12-13T20:33:33Z" },
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.943, resetTime: "2026-12-07T17:25:29Z" },
          ],
        },
        {
          displayName: "Claude and GPT models",
          buckets: [
            { bucketId: "3p-weekly", window: "weekly", remainingFraction: 1, resetTime: "1970-01-01T00:00:00Z" },
            { bucketId: "3p-5h", window: "5h", remainingFraction: 0 },
          ],
        },
      ],
    });
  });

  expect(calls).toHaveLength(2);
  expect(calls[0]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
  expect(calls[0]!.body).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
  expect(calls[0]!.auth).toBe("Bearer ya29.token");
  expect(calls[0]!.userAgent).toMatch(/^antigravity\/cli\//);
  expect(calls[1]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
  expect(calls[1]!.body).toEqual({ project: "aicode-consumers" });

  expect(usage.plan).toBe("Antigravity");
  expect(usage.allowed).toBe(true);
  expect(usage.limitReached).toBe(false);
  expect(usage.windows).toEqual([
    { limitName: "Gemini Models", meteredFeature: null, kind: "primary", usedPercent: 5.7, durationSeconds: 5 * 3600, resetsAt: "2026-12-07T17:25:29.000Z" },
    { limitName: "Gemini Models", meteredFeature: null, kind: "secondary", usedPercent: 11.9, durationSeconds: 7 * 86400, resetsAt: "2026-12-13T20:33:33.000Z" },
    { limitName: "Claude and GPT models", meteredFeature: "3p-5h", kind: "primary", usedPercent: 100, durationSeconds: 5 * 3600, resetsAt: null, limitReached: true },
    { limitName: "Claude and GPT models", meteredFeature: "3p-weekly", kind: "secondary", usedPercent: 0, durationSeconds: 7 * 86400, resetsAt: null },
  ]);
});

test("reports rejected credentials as a SubscriptionUsageError", async () => {
  await expect(fetchAntigravitySubscriptionUsage("expired", async () => new Response("unauthorized", { status: 401 })))
    .rejects.toThrow(SubscriptionUsageError);
});
