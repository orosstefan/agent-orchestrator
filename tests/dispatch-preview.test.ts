import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dispatch } from "../src/commands/dispatch.ts";
import { runnerFixture } from "./runner-fixture.ts";

// The recipe's device preview, customizations.orchestrator.preview, as ctrl dispatch puts it in
// the job or refuses it.
describe("ctrl dispatch and the device preview", { timeout: 60_000 }, () => {
  const t = runnerFixture({ dispatch });
  const { approve, commit, ctrl, draft, posted } = t;

  const recipe = (orchestrator: unknown) => {
    mkdirSync(join(t.store, ".devcontainer"), { recursive: true });
    // JSON with comments, as the format allows.
    commit(
      ".devcontainer/devcontainer.json",
      `// the recipe\n{ "customizations": { "orchestrator": ${JSON.stringify(orchestrator)} }, }\n`,
    );
  };
  const dispatched = async (title: string) => {
    const id = await draft({ title });
    await approve(id);
    return { id, result: await ctrl(["dispatch", "todo-app", id]) };
  };
  const setting = { device: "ios", port: 8081, link: "myapp://open?url=${url}" };

  it("submits a job without a preview for a project without a dev container", async () => {
    const { result } = await dispatched("No recipe");
    expect(result.status, result.stderr).toBe(0);
    expect(posted()[0].body).not.toHaveProperty("preview");
  });

  it("puts the recipe's setting in the job", async () => {
    recipe({ preview: setting });
    const { result } = await dispatched("Declared preview");
    expect(result.status, result.stderr).toBe(0);
    expect(posted().at(-1)!.body).toMatchObject({ preview: setting });
  });

  it("submits a job without a preview when the recipe sets none", async () => {
    recipe({});
    const before = posted().length;
    const { result } = await dispatched("Recipe without preview");
    expect(result.status, result.stderr).toBe(0);
    expect(posted()).toHaveLength(before + 1);
    expect(posted().at(-1)!.body).not.toHaveProperty("preview");
  });

  it.each([
    [{ ...setting, device: "android" }, "customizations.orchestrator.preview.device"],
    [{ ...setting, port: 0 }, "customizations.orchestrator.preview.port"],
    [{ ...setting, port: 65536 }, "customizations.orchestrator.preview.port"],
    [{ ...setting, port: 80.5 }, "customizations.orchestrator.preview.port"],
    [{ ...setting, port: "8081" }, "customizations.orchestrator.preview.port"],
    [{ ...setting, link: "myapp://open" }, "customizations.orchestrator.preview.link"],
    [{ ...setting, link: 7 }, "customizations.orchestrator.preview.link"],
  ])("refuses %j, naming %s, before anything is submitted", async (preview, field) => {
    recipe({ preview });
    const before = posted().length;
    const { result } = await dispatched(`Refused ${field} ${JSON.stringify(preview)}`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(field);
    expect(posted()).toHaveLength(before);
  });
});
