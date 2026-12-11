// The visible browser at a UI preview gate: its DevTools page targets, most recently active
// first, with the HTTP status Chromium itself got for each tab's page and whether its document finished
// loading.
export type BrowserTab = { type: string; url: string; status?: number; ready?: boolean };

// Why the browser is not showing only loaded pages of the app, front tab first, or null when it
// is: the front tab, and every tab behind it, must be a page that loaded, on the dev server at
// `address` when it is known.
// The dev server's host, port and protocol: localhost and 127.0.0.1 are the same machine.
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
const sameServer = (url: string, address: string) => {
  try {
    const a = new URL(url);
    const b = new URL(address);
    const host =
      a.hostname === b.hostname || (loopback.has(a.hostname) && loopback.has(b.hostname));
    return host && a.protocol === b.protocol && a.port === b.port;
  } catch {
    return false;
  }
};

export const tabsProblem = (tabs: BrowserTab[], address = ""): string | null => {
  const pages = tabs.filter((tab) => tab.type === "page");
  if (pages.length === 0) return "the browser has no tab open.";
  for (const [index, tab] of pages.entries()) {
    const which = index === 0 ? "the front tab" : `tab ${index + 1}`;
    const { url, status, ready } = tab;
    if (url === "" || url.startsWith("about:"))
      return `${which} is blank (${url || "no address"}).`;
    if (url.startsWith("chrome-error:")) return `${which} shows a browser error page.`;
    if (status !== undefined && status >= 400) return `${which} (${url}) got HTTP ${status}.`;
    if (/^https?:/.test(url) && (!status || ready !== true))
      return `${which} (${url}) has not finished loading.`;
    if (address && !sameServer(url, address))
      return `${which} (${url}) is not on the dev server ${address}.`;
  }
  return null;
};
