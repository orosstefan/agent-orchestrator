import { describe, expect, it } from "vitest";
import { tabsProblem } from "../src/browser.ts";

const page = (url: string, status?: number) => ({ type: "page", url, status, ready: true });

describe("tabsProblem", () => {
  it("accepts loaded pages of the app", () => {
    expect(
      tabsProblem([page("http://localhost:9002/login", 200), page("http://localhost:9002/a", 200)]),
    ).toBeNull();
  });
  it("rejects no tab, blank, about:, error and HTTP error pages", () => {
    expect(tabsProblem([{ type: "service_worker", url: "http://x" }])).toMatch(/no tab/);
    expect(tabsProblem([page("")])).toMatch(/front tab is blank/);
    expect(tabsProblem([page("about:blank")])).toMatch(/blank/);
    expect(tabsProblem([page("chrome-error://chromewebdata/")])).toMatch(/error page/);
    expect(tabsProblem([page("http://localhost:9002//login", 404)])).toMatch(/HTTP 404/);
  });
  it("rejects a leftover bad tab behind a healthy front tab", () => {
    expect(tabsProblem([page("http://localhost:9002/", 200), page("about:blank")])).toMatch(
      /tab 2 is blank/,
    );
  });
  it("rejects a tab still loading or without a status", () => {
    expect(tabsProblem([{ ...page("http://h:1/", 200), ready: false }])).toMatch(/not finished/);
    expect(tabsProblem([page("http://h:1/")])).toMatch(/not finished/);
  });
  it("rejects a tab on another host with the same port", () => {
    expect(tabsProblem([page("http://example.org:9002/", 200)], "http://localhost:9002")).toMatch(
      /not on the dev/,
    );
  });
  it("rejects a tab that is not on the dev server", () => {
    const server = "http://localhost:9002";
    expect(tabsProblem([page("http://127.0.0.1:9002/x", 200)], server)).toBeNull();
    expect(tabsProblem([page("http://localhost:9222/", 200)], server)).toMatch(/not on the dev/);
  });
});
