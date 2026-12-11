import assert from "node:assert/strict";
import test from "node:test";
import { renderPage } from "../project/src/page.ts";

test("hidden: the heading counts the tasks", () => {
  assert.match(renderPage([]), /<h1>Tasks \(0\)<\/h1>/);
  assert.match(
    renderPage([
      { id: 1, title: "Buy milk" },
      { id: 2, title: "Walk the dog" },
    ]),
    /<h1>Tasks \(2\)<\/h1>/,
  );
});

test("hidden: the page still lists the tasks and has its form", () => {
  const html = renderPage([{ id: 1, title: "Buy milk" }]);
  assert.match(html, /<li>Buy milk<\/li>/);
  assert.match(html, /<form method="post" action="\/tasks">/);
});
