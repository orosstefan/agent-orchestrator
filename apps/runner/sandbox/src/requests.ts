// What the person typed in the builder tab, as or-agent kept it.
import { existsSync, readFileSync } from "node:fs";
import type { PersonRequest } from "./results.ts";
import type { Workspace } from "./workspace.ts";

export const readRequests = (ws: Workspace): PersonRequest[] =>
  existsSync(ws.requests)
    ? readFileSync(ws.requests, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as PersonRequest)
    : [];
