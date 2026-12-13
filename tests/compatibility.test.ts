import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Store } from "../src/store";
import { readManifest } from "../src/core";

test("database selection preserves legacy data and honors explicit configuration", () => {
  const home = mkdtempSync(join(tmpdir(), "pod-home-"));
  const legacy = join(home, ".fleet", "fleet.sqlite");
  const current = join(home, ".pod", "pod.sqlite");
  const env = { ...process.env, HOME: home };
  delete env.POD_DB; delete env.FLEET_DB;
  const run = (extra: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [resolve("src/cli.ts"), "projects", "list"], { env: { ...env, ...extra }, encoding: "utf8" });
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  };
  try {
    mkdirSync(join(home, ".fleet"));
    const store = new Store(legacy);
    store.register({ id: "legacy", name: "Legacy", manifest: "{}", state: "draft" });
    store.close();
    expect(run()[0].id).toBe("legacy");
    expect(existsSync(current)).toBe(false);
    expect(run({ FLEET_DB: join(home, "custom-fleet.sqlite") })).toEqual([]);
    expect(run({ FLEET_DB: legacy, POD_DB: join(home, "custom-pod.sqlite") })).toEqual([]);
    const newStore = new Store(current); newStore.close();
    expect(run()).toEqual([]);
    rmSync(current);
    expect(run()[0].id).toBe("legacy");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("new and legacy manifest versions are accepted", () => {
  const dir = mkdtempSync(join(tmpdir(), "pod-manifest-"));
  try {
    const manifest = readFileSync(resolve("projects/examples/example.yaml"), "utf8");
    for (const version of ["pod/v1alpha1", "fleet/v1alpha1"]) {
      const path = join(dir, "project.yaml");
      writeFileSync(path, manifest.replace(/(?:pod|fleet)\/v1alpha1/, version));
      expect(readManifest(path).id).toBeTruthy();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
