import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openOnIphone, previewLink } from "../src/device.ts";

const phone = (udid: string, over: Record<string, string> = {}) => ({
  hardwareProperties: { udid, platform: "iOS", reality: "physical", ...over },
  connectionProperties: { transportType: over.transportType ?? "wired" },
});

// A devicectl that lists `devices` and records the other commands.
const fake = (devices: unknown[], open = { status: 0, stdout: "", stderr: "" }) => {
  const calls: string[][] = [];
  const exec = async (args: string[]) => {
    calls.push(args);
    if (args[0] === "list") {
      writeFileSync(args[3]!, JSON.stringify({ result: { devices } }));
      return { status: 0, stdout: "", stderr: "" };
    }
    return open;
  };
  return { exec, calls };
};

describe("the device preview link", () => {
  it("fills ${url} URL-encoded", () => {
    expect(previewLink("app://dev/?url=${url}", "http://100.1.2.3:3019")).toBe(
      "app://dev/?url=http%3A%2F%2F100.1.2.3%3A3019",
    );
  });
});

describe("opening the link on an iPhone", () => {
  const link = "app://dev/?url=x";

  it("opens it on the one iPhone plugged in by cable", async () => {
    const { exec, calls } = fake([
      phone("U1"),
      phone("U2", { transportType: "localNetwork" }),
      phone("M", { platform: "macOS" }),
    ]);
    expect(await openOnIphone(link, "darwin", exec)).toContain("Opened the link");
    expect(calls.at(-1)).toEqual(["device", "process", "openURL", "--device", "U1", link]);
  });

  it("says why in one line with none, several, a failed open, no Mac, or no devicectl", async () => {
    expect(await openOnIphone(link, "darwin", fake([]).exec)).toContain("No iPhone");
    const two = fake([phone("A"), phone("B")]);
    expect(await openOnIphone(link, "darwin", two.exec)).toContain("2 iPhones");
    expect(two.calls).toHaveLength(1);
    const failed = fake([phone("A")], { status: 1, stdout: "", stderr: "ERROR: locked\n" });
    expect(await openOnIphone(link, "darwin", failed.exec)).toContain(
      "Could not open the link on the iPhone (ERROR: locked)",
    );
    expect(await openOnIphone(link, "linux", fake([]).exec)).toContain("not a Mac");
    const missing = async () => {
      throw Object.assign(new Error("spawn xcrun ENOENT"), { code: "ENOENT" });
    };
    expect(await openOnIphone(link, "darwin", missing)).toContain("not installed");
  });
});
