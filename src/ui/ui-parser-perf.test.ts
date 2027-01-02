import { describe, expect, it } from "vitest";
import { isSensitiveKey, redactSecretsForDisplay } from "../shared/secret-redaction.js";
import { heldTailStart } from "./parse-stdout.js";

// Dinesh review 6587847965 on #35: labelled secrets must not backtrack
// quadratically on long alphanumeric runs.
const canary = ["canary", "perf", "value", "97531"].join("");
const longRun = "a".repeat(100_000);

function timed<T>(fn: () => T): { result: T; ms: number } {
  const start = performance.now();
  const result = fn();
  return { result, ms: performance.now() - start };
}

describe("labelled-secret redaction performance", { timeout: 120_000 }, () => {
  it("handles a 100,000-character alphanumeric run in under 200 ms", () => {
    const { result, ms } = timed(() => redactSecretsForDisplay(longRun));
    expect(result === longRun).toBe(true);
    expect(ms).toBeLessThan(200);
  });

  it("redacts a 100,000-character name ending in _KEY= in under 200 ms", () => {
    const { result, ms } = timed(() => redactSecretsForDisplay(longRun + "_KEY=" + canary + " done"));
    expect(result === longRun + "_KEY=[REDACTED] done").toBe(true);
    expect(ms).toBeLessThan(200);
  });

  it("keeps heldTailStart and isSensitiveKey linear on long runs", () => {
    const trailing = "x " + longRun + " _KEY";
    const held = timed(() => [
      heldTailStart(trailing),
      heldTailStart(longRun.slice(0, 1000) + "-" + longRun + " after"),
      heldTailStart("x " + longRun + "_KEY=" + canary),
    ]);
    expect(held.result[2]).toBe(2);
    expect(held.ms).toBeLessThan(200);

    const keys = timed(() => [isSensitiveKey(longRun), isSensitiveKey(longRun + "_KEY")]);
    expect(keys.result).toEqual([false, true]);
    expect(keys.ms).toBeLessThan(200);
  });

  it("still redacts a sensitive name that follows a separator", () => {
    expect(redactSecretsForDisplay("value,STRIPE_KEY=" + canary + " done")).toBe("value,STRIPE_KEY=[REDACTED] done");
    expect(redactSecretsForDisplay('{"DB_PASSWORD": "' + canary + '"}')).toBe('{"DB_PASSWORD": "[REDACTED]"}');
    expect(redactSecretsForDisplay("max_tokens: 128")).toBe("max_tokens: 128");
  });
});
