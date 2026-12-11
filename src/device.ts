// The run tab's way onto the person's iPhone: on macOS, when exactly one physical iPhone is
// plugged in by cable, `xcrun devicectl` opens the recipe's link on it. Everything else answers
// with one line saying why, and the QR code stays the way in.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAsync } from "./process.ts";

type Devicectl = (args: string[]) => Promise<{ status: number; stdout: string; stderr: string }>;

const devicectl: Devicectl = (args) =>
  runAsync("xcrun", ["devicectl", ...args], { allowFailure: true, timeout: 60_000 });

// The link with the preview's address filled in, URL-encoded.
export const previewLink = (link: string, previewUrl: string) =>
  link.replaceAll("${url}", encodeURIComponent(previewUrl));

type Listed = {
  hardwareProperties?: { udid?: string; platform?: string; reality?: string };
  connectionProperties?: { transportType?: string };
};

// Opens `link` on the one iPhone connected by cable. Resolves to the line the tab prints.
export const openOnIphone = async (
  link: string,
  platform: string = process.platform,
  exec: Devicectl = devicectl,
): Promise<string> => {
  if (platform !== "darwin") return "Not opening it on an iPhone: this host is not a Mac.";
  if (!/^[a-z][a-z0-9+.-]*:/i.test(link)) {
    return "Not opening it on an iPhone: the recipe's link is not a URL with a scheme.";
  }
  const dir = mkdtempSync(join(tmpdir(), "or-devices-"));
  try {
    const file = join(dir, "devices.json");
    let listed;
    try {
      listed = await exec(["list", "devices", "--json-output", file]);
    } catch (error) {
      const missing = (error as { code?: string }).code === "ENOENT";
      return missing
        ? "Not opening it on an iPhone: xcrun devicectl is not installed."
        : `Not opening it on an iPhone: listing devices failed (${(error as Error).message}).`;
    }
    if (listed.status !== 0) {
      return "Not opening it on an iPhone: xcrun devicectl could not list devices.";
    }
    let devices: Listed[];
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { result?: { devices?: Listed[] } };
      devices = parsed.result?.devices ?? [];
    } catch {
      return "Not opening it on an iPhone: xcrun devicectl listed no readable devices.";
    }
    const phones = devices.filter(
      (device) =>
        device.hardwareProperties?.platform === "iOS" &&
        device.hardwareProperties.reality === "physical" &&
        device.connectionProperties?.transportType === "wired" &&
        device.hardwareProperties.udid,
    );
    if (phones.length === 0) return "No iPhone is plugged in by cable; scan the QR code.";
    if (phones.length > 1) {
      return `${phones.length} iPhones are plugged in by cable; scan the QR code.`;
    }
    const udid = phones[0]!.hardwareProperties!.udid!;
    let opened;
    try {
      opened = await exec(["device", "process", "openURL", "--device", udid, link]);
    } catch (error) {
      return `Could not open the link on the iPhone (${(error as Error).message}); scan the QR code.`;
    }
    if (opened.status !== 0) {
      const reason = (opened.stderr.trim() || opened.stdout.trim()).split("\n").at(-1);
      return `Could not open the link on the iPhone${reason ? ` (${reason})` : ""}; scan the QR code.`;
    }
    return "Opened the link on the iPhone plugged in by cable.";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
