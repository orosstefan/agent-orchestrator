import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  knownSecrets,
  parseSpans,
  redact,
  redactSpan,
  runSpanId,
  serializeSpans,
  sha256Hex,
  traceIdFor,
  type Span,
} from "../src/index.ts";

describe("trace", () => {
  it("hashes like SHA-256", () => {
    for (const text of ["", "abc", "x".repeat(55), "x".repeat(56), "x".repeat(64), "héllo ☃"]) {
      expect(sha256Hex(text)).toBe(createHash("sha256").update(text).digest("hex"));
    }
  });

  it("derives the trace and run span IDs from the names", () => {
    expect(traceIdFor("todo-app", "todo-01")).toBe(
      createHash("sha256").update("todo-app/todo-01").digest("hex").slice(0, 32),
    );
    expect(runSpanId("run-1")).toBe(
      createHash("sha256").update("run-1").digest("hex").slice(0, 16),
    );
  });

  it("serializes a span as one OTLP JSON line and reads it back", () => {
    const span: Span = {
      traceId: traceIdFor("p", "i"),
      spanId: "00000000000000aa",
      parentSpanId: "00000000000000bb",
      name: "check 1",
      startMs: 1_700_000_000_123,
      endMs: 1_700_000_001_123,
      attributes: { a: "s", b: 3, c: 1.5, d: true },
      error: "exited 1",
      events: [
        { name: "exception", timeMs: 1_700_000_001_000, attributes: { "exception.message": "x" } },
      ],
    };
    const line = serializeSpans([span]);
    expect(line).not.toContain("\n");
    const raw = JSON.parse(line).resourceSpans[0].scopeSpans[0].spans[0];
    expect(raw).toMatchObject({
      kind: 1,
      startTimeUnixNano: "1700000000123000000",
      status: { code: 2, message: "exited 1" },
    });
    expect(raw.attributes).toEqual([
      { key: "a", value: { stringValue: "s" } },
      { key: "b", value: { intValue: "3" } },
      { key: "c", value: { doubleValue: 1.5 } },
      { key: "d", value: { boolValue: true } },
    ]);
    expect(parseSpans(JSON.parse(line))).toEqual([span]);
  });

  it("knows the project's development keys as secrets, except short values", () => {
    const secrets = knownSecrets({
      PROJECT_ENV: JSON.stringify({ STRIPE_KEY: "sk_test_long_value", PORT: "5432" }),
    });
    expect(secrets).toEqual([{ name: "STRIPE_KEY", value: "sk_test_long_value" }]);
  });

  it("redacts known secret values in a span's text, and in the base64 login's tokens", () => {
    const login = btoa(
      JSON.stringify({ tokens: { access: 'a"b', refresh: "r-1" }, other: "keep" }),
    );
    const secrets = knownSecrets({ GITHUB_TOKEN: "ghp_secret", CODEX_AUTH_JSON: login });
    expect(redact('ghp_secret a"b r-1 keep', secrets)).toBe(
      "[redacted:GITHUB_TOKEN] [redacted:CODEX_AUTH_JSON] [redacted:CODEX_AUTH_JSON] keep",
    );
    expect(redact(login, secrets)).toBe("[redacted:CODEX_AUTH_JSON]");
    // Values that look like JSON or IDs cannot damage the record.
    const span: Span = {
      traceId: traceIdFor("p", "i"),
      spanId: "00000000000000aa",
      name: "resourceSpans",
      startMs: 1,
      endMs: 2,
      attributes: { "tok-key": "tok", n: 5 },
      error: "tok failed",
    };
    const hostile = [
      { name: "A", value: "resourceSpans" },
      { name: "B", value: "00000000000000aa" },
      { name: "C", value: "tok" },
    ];
    const redacted = redactSpan(span, hostile);
    expect(redacted).toMatchObject({
      spanId: "00000000000000aa",
      name: "[redacted:A]",
      attributes: { "[redacted:C]-key": "[redacted:C]", n: 5 },
      error: "[redacted:C] failed",
    });
    expect(parseSpans(JSON.parse(serializeSpans([redacted])))).toHaveLength(1);
  });

  it("keeps numbers valid in OTLP JSON", () => {
    const span: Span = {
      traceId: traceIdFor("p", "i"),
      spanId: "00000000000000aa",
      name: "n",
      startMs: 1,
      endMs: 2,
      attributes: { big: 1e21, inf: Infinity, ok: 7 },
    };
    const raw = JSON.parse(serializeSpans([span])).resourceSpans[0].scopeSpans[0].spans[0];
    expect(raw.attributes).toEqual([
      { key: "big", value: { doubleValue: 1e21 } },
      { key: "inf", value: { stringValue: "Infinity" } },
      { key: "ok", value: { intValue: "7" } },
    ]);
  });
});
