import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sandbox } from "./sandbox.ts";

const ehDev = fileURLToPath(new URL("../or-dev", import.meta.url));

describe("the dev server's address", () => {
  let box: ReturnType<typeof sandbox>;

  const url = () => {
    const result = spawnSync(ehDev, ["url"], { env: box.env, encoding: "utf8" });
    return { status: result.status, out: result.stdout.trim(), error: result.stderr.trim() };
  };
  const log = (text: string) => {
    mkdirSync(join(box.ws, "logs"), { recursive: true });
    writeFileSync(join(box.ws, "logs/dev.log"), text, { flag: "a" });
  };

  beforeEach(() => {
    box = sandbox();
  });
  afterEach(() => box.cleanup());

  it("is the first address the dev server printed since it last started, without colors", () => {
    log("── or-dev: pnpm dev · 10:00:00 UTC ──\nTodo page at http://127.0.0.1:3000/\n");
    log("── or-dev: pnpm dev · 10:05:00 UTC ──\n  VITE v7 ready\n");
    log("  ➜  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\n");
    log("  ➜  Network: use --host to expose\n");
    expect(url()).toEqual({ status: 0, out: "http://localhost:5173", error: "" });
  });

  it("leaves out the punctuation around it", () => {
    log("── or-dev: python3 -m http.server · 10:00:00 UTC ──\n");
    log("Serving HTTP on 127.0.0.1 port 8000 (http://127.0.0.1:8000/) ...\n");
    expect(url().out).toBe("http://127.0.0.1:8000");
  });

  it("has no trailing slash, so a path joins with one slash", () => {
    log("── or-dev: pnpm dev · 10:00:00 UTC ──\nLocal: http://localhost:9002/\n");
    expect(`${url().out}/login`).toBe("http://localhost:9002/login");
  });

  it("is unknown until the dev server prints one", () => {
    log("── or-dev: pnpm dev · 10:00:00 UTC ──\nstarting\n");
    expect(url()).toMatchObject({ status: 1, out: "" });
  });
});
