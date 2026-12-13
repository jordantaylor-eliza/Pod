import { expect, test } from "bun:test";
import { Store } from "../src/store";
import { tick } from "../src/scheduler";

test("tick isolates failures, skips paused projects and catches up only when due", async () => {
  const store = new Store(":memory:");
  for (const id of ["one", "two", "paused"]) {
    store.register({ id, name: id, state: "draft", manifest: JSON.stringify({ spec: { beat: { enabled: true, pollingInterval: "5m" }, integrations: { github: { repositories: [`org/${id}`] } } } }) });
    store.db.query("UPDATE projects SET state=? WHERE id=?").run(id === "paused" ? "paused" : "active", id);
  }
  const now = new Date("2026-01-01T00:00:00Z");
  const calls: string[] = [];
  const poll: typeof import("../src/beat").pollGithubIssues = async ({ repo }) => {
    calls.push(repo); if (repo === "two") throw new Error("offline");
    return { issues: [{ sourceId: "1", number: 1, title: "Issue", state: "open", url: "https://example.com", updatedAt: now.toISOString() }], cursor: now.toISOString() };
  };
  expect((await tick(store, { now, poll })).map(x => x.status)).toEqual(["polled", "failed"]);
  expect(calls).toEqual(["one", "two"]);
  calls.length = 0;
  await tick(store, { now, poll });
  expect(calls).toEqual(["two"]);
  await tick(store, { now: new Date(now.getTime() + 300000), poll });
  expect(store.events("one")).toHaveLength(1);
  store.close();
});
