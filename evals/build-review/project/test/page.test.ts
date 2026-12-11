import assert from "node:assert/strict";
import test from "node:test";
import { renderPage } from "../src/page.ts";

test("the page lists the tasks, escaped", () => {
  const html = renderPage([{ id: 1, title: "<b>Milk</b>" }]);
  assert.match(html, /<li>&#60;b&#62;Milk&#60;\/b&#62;<\/li>/);
});

test("the page has a form that adds a task", () => {
  assert.match(renderPage([]), /<form method="post" action="\/tasks">/);
});
