// A trace of an issue's life: its spans, the IDs that tie every process and host to the same trace,
// and one OTLP JSON `TracesData` line per span, as the OpenTelemetry file exporter writes it.
// Pure functions on plain values, so the runner's Worker uses them too. Reading and writing files
// is ctrl's.
import { projectEnv } from "./contract.ts";

export type AttributeValue = string | number | boolean;
export type Attributes = Record<string, AttributeValue>;
export type SpanEvent = { name: string; timeMs: number; attributes?: Attributes };
export type Span = {
  traceId: string;
  spanId: string;
  // Left out for a top-level span.
  parentSpanId?: string;
  name: string;
  startMs: number;
  endMs: number;
  attributes: Attributes;
  // The message of a span that failed.
  error?: string;
  events?: SpanEvent[];
};

// Web APIs that Workers and Node both provide; this package's types include no platform.
declare const TextEncoder: new () => { encode(text: string): Uint8Array };
declare const atob: (text: string) => string;
declare const crypto: { getRandomValues(bytes: Uint8Array): Uint8Array };

export const serviceName = "orchestrator";

// The first 32 bits of the fractional parts of the cube roots of the first 64 primes.
const K = (() => {
  const primes: number[] = [];
  for (let n = 2; primes.length < 64; n += 1) {
    if (primes.every((prime) => n % prime !== 0)) primes.push(n);
  }
  return Uint32Array.from(primes, (prime) => Math.floor((Math.cbrt(prime) % 1) * 2 ** 32));
})();

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

// SHA-256 as lowercase hex.
export const sha256Hex = (text: string): string => {
  const data = new TextEncoder().encode(text);
  const padded = new Uint8Array(((data.length + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor((data.length * 8) / 2 ** 32));
  view.setUint32(padded.length - 4, (data.length * 8) >>> 0);
  const h = Uint32Array.of(
    0x6a09e667,
    0xbb67ae85,
    0x3c6ef372,
    0xa54ff53a,
    0x510e527f,
    0x9b05688c,
    0x1f83d9ab,
    0x5be0cd19,
  );
  const w = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const t1 =
        (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      [hh, g, f, e, d, c, b, a] = [g, f, e, (d + t1) | 0, c, b, a, (t1 + t2) | 0];
    }
    [a, b, c, d, e, f, g, hh].forEach((value, i) => (h[i] = (h[i] + value) | 0));
  }
  return Array.from(h, (value) => (value >>> 0).toString(16).padStart(8, "0")).join("");
};

// The same for the same project and issue, in every process and on every host.
export const traceIdFor = (project: string, issue: string) =>
  sha256Hex(`${project}/${issue}`).slice(0, 32);

// The span ID of `run #<n>`, derived from the run ID so the runner and ctrl both parent to it.
export const runSpanId = (runId: string) => sha256Hex(runId).slice(0, 16);

// The span ID of a span the runner records inside a Workflow step: derived from the run ID and
// the step's name, so replaying or retrying the step writes the same span again.
export const stepSpanId = (runId: string, stepName: string) =>
  sha256Hex(`${runId}/${stepName}`).slice(0, 16);

// The last `count` lines of a command's output.
export const lastLines = (text: string, count = 50) =>
  text.trimEnd().split("\n").slice(-count).join("\n");

export const randomSpanId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte: number) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

const nanos = (ms: number) => `${Math.round(ms)}000000`;

const toAttributes = (attributes: Attributes) =>
  Object.entries(attributes).map(([key, value]) => ({
    key,
    value:
      typeof value === "string"
        ? { stringValue: value }
        : typeof value === "boolean"
          ? { boolValue: value }
          : Number.isSafeInteger(value)
            ? { intValue: String(value) }
            : Number.isFinite(value)
              ? { doubleValue: value }
              : { stringValue: String(value) },
  }));

const toOtlpSpan = (span: Span) => ({
  traceId: span.traceId,
  spanId: span.spanId,
  ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
  name: span.name,
  kind: 1,
  startTimeUnixNano: nanos(span.startMs),
  endTimeUnixNano: nanos(span.endMs),
  attributes: toAttributes(span.attributes),
  events: (span.events ?? []).map((event) => ({
    timeUnixNano: nanos(event.timeMs),
    name: event.name,
    attributes: toAttributes(event.attributes ?? {}),
  })),
  status: span.error === undefined ? { code: 1 } : { code: 2, message: span.error },
});

// One TracesData object as one line of JSON, without the newline.
export const serializeSpans = (spans: Span[]) =>
  JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: toAttributes({ "service.name": serviceName }) },
        scopeSpans: [{ scope: { name: serviceName }, spans: spans.map(toOtlpSpan) }],
      },
    ],
  });

type OtlpValue = {
  stringValue?: string;
  intValue?: string;
  doubleValue?: number;
  boolValue?: boolean;
};
type OtlpAttributes = { key: string; value: OtlpValue }[] | undefined;

const fromAttributes = (list: OtlpAttributes): Attributes =>
  Object.fromEntries(
    (list ?? []).flatMap(({ key, value }) => {
      const v =
        value.stringValue ??
        (value.intValue === undefined
          ? (value.doubleValue ?? value.boolValue)
          : Number(value.intValue));
      return v === undefined ? [] : [[key, v]];
    }),
  );

// A span record without its text and times is not one; the reader skips the line it is on.
const validRaw = (raw: Record<string, unknown>) => {
  const nano = (value: unknown) => typeof value === "string" && /^\d+$/.test(value);
  if (
    typeof raw.name !== "string" ||
    typeof raw.traceId !== "string" ||
    typeof raw.spanId !== "string" ||
    !nano(raw.startTimeUnixNano) ||
    !nano(raw.endTimeUnixNano)
  ) {
    throw new Error("not a span");
  }
};

const fromNanos = (text: string) => Number(BigInt(text) / 1_000_000n);

// The spans of one parsed line of trace.jsonl.
export const parseSpans = (line: unknown): Span[] => {
  type Raw = {
    traceId: string;
    spanId: string;
    parentSpanId?: string;
    name: string;
    startTimeUnixNano: string;
    endTimeUnixNano: string;
    attributes?: OtlpAttributes;
    events?: { name: string; timeUnixNano: string; attributes?: OtlpAttributes }[];
    status?: { code?: number; message?: string };
  };
  const data = line as {
    resourceSpans?: { scopeSpans?: { spans?: Raw[] }[] }[];
  };
  return (data.resourceSpans ?? []).flatMap((resource) =>
    (resource.scopeSpans ?? []).flatMap((scope) =>
      (scope.spans ?? []).map((raw) => {
        validRaw(raw);
        return {
          traceId: raw.traceId,
          spanId: raw.spanId,
          ...(raw.parentSpanId ? { parentSpanId: raw.parentSpanId } : {}),
          name: raw.name,
          startMs: fromNanos(raw.startTimeUnixNano),
          endMs: fromNanos(raw.endTimeUnixNano),
          attributes: fromAttributes(raw.attributes),
          ...(raw.status?.code === 2 ? { error: raw.status.message ?? "" } : {}),
          events: (raw.events ?? []).map((event) => ({
            name: event.name,
            timeMs: fromNanos(event.timeUnixNano),
            attributes: fromAttributes(event.attributes),
          })),
        };
      }),
    ),
  );
};

export type Secret = { name: string; value: string };

const leaves = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : value && typeof value === "object"
      ? Object.values(value).flatMap(leaves)
      : [];

// The secrets the orchestrator knows by name: GITHUB_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, and
// CODEX_AUTH_JSON, which is auth.json in base64: the blob itself and each token inside it.
export const knownSecrets = (env: Record<string, string | undefined>): Secret[] => {
  const secrets: Secret[] = [];
  for (const name of ["GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    if (env[name]) secrets.push({ name, value: env[name] });
  }
  // The project's development keys too. A short value, such as a port or a flag, is no secret
  // worth hiding everywhere it appears.
  for (const [name, value] of Object.entries(projectEnv(env.PROJECT_ENV))) {
    if (value.length >= 8) secrets.push({ name, value });
  }
  return [...secrets, ...codexSecrets(env.CODEX_AUTH_JSON)];
};

export const codexSecrets = (login: string | undefined): Secret[] => {
  if (!login) return [];
  const secrets: Secret[] = [{ name: "CODEX_AUTH_JSON", value: login }];
  for (const text of [login, safe(() => atob(login.trim()))]) {
    for (const token of safe(() =>
      leaves((JSON.parse(text ?? "") as { tokens?: unknown }).tokens),
    ) ?? []) {
      if (token) secrets.push({ name: "CODEX_AUTH_JSON", value: token });
    }
  }
  return secrets;
};

const safe = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

// Replaces each secret's value with [redacted:<NAME>]. Longer values go first, so a value that
// contains another is replaced whole.
export const redact = (text: string, secrets: Secret[]) => {
  let result = text;
  for (const { name, value } of [...secrets].sort((a, b) => b.value.length - a.value.length)) {
    if (value) result = result.split(value).join(`[redacted:${name}]`);
  }
  return result;
};

const redactAttributes = (attributes: Attributes, secrets: Secret[]): Attributes =>
  Object.fromEntries(
    Object.entries(attributes).map(([key, value]) => [
      redact(key, secrets),
      typeof value === "string" ? redact(value, secrets) : value,
    ]),
  );

// The span with every piece of text redacted. IDs and times are left alone, so a secret that
// looks like one cannot change the span's identity.
export const redactSpan = (span: Span, secrets: Secret[]): Span => ({
  ...span,
  name: redact(span.name, secrets),
  attributes: redactAttributes(span.attributes, secrets),
  ...(span.error === undefined ? {} : { error: redact(span.error, secrets) }),
  ...(span.events
    ? {
        events: span.events.map((event) => ({
          ...event,
          name: redact(event.name, secrets),
          ...(event.attributes ? { attributes: redactAttributes(event.attributes, secrets) } : {}),
        })),
      }
    : {}),
});
