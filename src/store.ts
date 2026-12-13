import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export type Project = { id: string; name: string; manifest: string; state: "draft" | "provisioning" | "active" | "paused" | "degraded" | "archived" };
export type Message = { id: string; from: string; to: string; subject: string; body: string; state: "pending" | "delivered" | "acknowledged" | "resolved" | "expired" | "failed"; createdAt: string; attempts: number };

function defaultDatabasePath(): string {
  const current = join(homedir(), ".pod", "pod.sqlite");
  const legacy = join(homedir(), ".fleet", "fleet.sqlite");
  return process.env.POD_DB ?? process.env.FLEET_DB ?? (existsSync(current) || !existsSync(legacy) ? current : legacy);
}

export class Store {
  readonly db: Database;
  constructor(path = defaultDatabasePath()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;");
    this.db.exec(`CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, manifest TEXT NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, sender TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS dependencies (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), depends_on TEXT NOT NULL REFERENCES projects(id), description TEXT NOT NULL, state TEXT NOT NULL, UNIQUE(project_id, depends_on, description));
      CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, timestamp TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL, source_id TEXT NOT NULL, occurred_at TEXT NOT NULL, received_at TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(project_id, source, source_id, occurred_at));
      CREATE TABLE IF NOT EXISTS source_cursors (project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL, cursor TEXT NOT NULL, PRIMARY KEY(project_id, source));
      CREATE TABLE IF NOT EXISTS approvals (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), action TEXT NOT NULL, state TEXT NOT NULL, created_at TEXT NOT NULL);`);
    const columns = this.db.query("PRAGMA table_info(messages)").all();
    if (!columns.some(column => typeof column === "object" && column !== null && "name" in column && column.name === "attempts")) this.db.exec("ALTER TABLE messages ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0");
  }
  close() { this.db.close(); }
  audit(action: string, detail: string) { this.db.query("INSERT INTO audit_log(timestamp, action, detail) VALUES (?, ?, ?)").run(new Date().toISOString(), action, detail); }
  projects(): Project[] { return this.db.query("SELECT id, name, manifest, state FROM projects ORDER BY id").all() as Project[]; }
  project(id: string): Project | null { return this.db.query("SELECT id, name, manifest, state FROM projects WHERE id = ?").get(id) as Project | null; }
  register(project: Project) {
    this.db.transaction(() => {
      const old = this.project(project.id);
      if (old?.state === "archived") throw new Error("Archived projects cannot be redeployed");
      this.db.query("INSERT INTO projects(id, name, manifest, state) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name=excluded.name, manifest=excluded.manifest").run(project.id, project.name, project.manifest, project.state);
      this.audit("project.register", project.id);
    })();
  }
  setState(id: string, state: Project["state"]) {
    this.db.transaction(() => {
      const project = this.project(id);
      if (!project) throw new Error(`Unknown project: ${id}`);
      if (project.state === "archived") throw new Error("Archived projects cannot change state");
      if (state === "active" && project.state !== "paused") throw new Error("Only paused projects can be resumed");
      if (state === "paused" && project.state !== "active") throw new Error("Only active projects can be paused");
      this.db.query("UPDATE projects SET state=? WHERE id=?").run(state, id);
      this.audit(`project.${state}`, id);
    })();
  }
  messages(project?: string): Message[] {
    const sql = "SELECT id, sender AS 'from', recipient AS 'to', subject, body, state, created_at AS createdAt, attempts FROM messages";
    return (project ? this.db.query(`${sql} WHERE sender=? OR recipient=? ORDER BY created_at, id`).all(project, project) : this.db.query(`${sql} ORDER BY created_at, id`).all()) as Message[];
  }
  send(from: string, to: string, subject: string, body: string): string {
    const id = crypto.randomUUID();
    this.db.transaction(() => {
    const source = this.project(from), target = this.project(to);
    if (!source || !target) throw new Error("Both message projects must be registered");
    if (source.state === "archived" || target.state === "archived") throw new Error("Archived projects cannot exchange messages");
    if (from !== to && (!crossProjectAllowed(source.manifest) || !crossProjectAllowed(target.manifest))) throw new Error("Cross-project messaging is forbidden by project policy");
      this.db.query("INSERT INTO messages(id, sender, recipient, subject, body, state, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)").run(id, from, to, subject, body, new Date().toISOString());
      this.audit("message.send", id);
    }).immediate();
    return id;
  }
  deliver(id: string, recipient: string) {
    return this.db.transaction(() => {
      const result = this.db.query("UPDATE messages SET attempts=attempts+1, state='delivered' WHERE id=? AND recipient=? AND attempts < 3 AND state IN ('pending', 'delivered')").run(id, recipient);
      if (!result.changes) throw new Error("Deliverable message not found for recipient");
      this.audit("message.deliver", id);
      return this.messages(recipient).find(message => message.id === id);
    }).immediate();
  }
  finishMessage(id: string, recipient: string, state: "resolved" | "expired" | "failed") {
    this.db.transaction(() => {
      const result = this.db.query("UPDATE messages SET state=? WHERE id=? AND recipient=? AND state IN ('pending', 'delivered', 'acknowledged')").run(state, id, recipient);
      if (!result.changes) throw new Error("Open message not found for recipient");
      this.audit(`message.${state}`, id);
    }).immediate();
  }
  ack(id: string, recipient: string) {
    this.db.transaction(() => {
      const result = this.db.query("UPDATE messages SET state='acknowledged' WHERE id=? AND recipient=? AND state IN ('pending', 'delivered')").run(id, recipient);
      if (!result.changes) throw new Error("Pending message not found for recipient");
      this.audit("message.ack", id);
    })();
  }
  dependency(project: string, dependsOn: string, description: string) {
    if (project === dependsOn) throw new Error("A project cannot depend on itself");
    const id = crypto.randomUUID();
    return this.db.transaction(() => {
    const a = this.project(project), b = this.project(dependsOn);
    if (!a || !b) throw new Error("Both dependency projects must be registered");
    if (a.state === "archived" || b.state === "archived") throw new Error("Archived projects cannot create dependencies");
    if (!crossProjectAllowed(a.manifest) || !crossProjectAllowed(b.manifest)) throw new Error("Cross-project dependencies are forbidden by project policy");
      const result = this.db.query("INSERT OR IGNORE INTO dependencies VALUES (?, ?, ?, ?, 'open')").run(id, project, dependsOn, description);
      if (result.changes) this.audit("dependency.create", `${project}:${dependsOn}`);
      return { created: result.changes > 0 };
    }).immediate();
  }
  dependencies() { return this.db.query("SELECT id, project_id AS projectId, depends_on AS dependsOn, description, state FROM dependencies ORDER BY project_id, depends_on").all(); }
  cursor(project: string, source: string): string | undefined {
    const row = this.db.query("SELECT cursor FROM source_cursors WHERE project_id=? AND source=?").get(project, source);
    if (typeof row === "object" && row !== null && "cursor" in row && typeof row.cursor === "string") return row.cursor;
    return undefined;
  }
  ingestIssues(project: string, source: string, issues: { sourceId: string; updatedAt: string }[], cursor: string | undefined) {
    this.db.transaction(() => {
      const record = this.project(project);
      if (!record) throw new Error(`Unknown project: ${project}`);
      if (record.state === "paused" || record.state === "archived") throw new Error("Paused or archived projects cannot ingest events");
      for (const issue of issues) this.db.query("INSERT OR IGNORE INTO events VALUES (?, ?, ?, ?, ?, ?, ?)").run(crypto.randomUUID(), project, source, issue.sourceId, issue.updatedAt, new Date().toISOString(), JSON.stringify(issue));
      if (cursor) this.db.query("INSERT INTO source_cursors VALUES (?, ?, ?) ON CONFLICT(project_id, source) DO UPDATE SET cursor=MAX(source_cursors.cursor, excluded.cursor)").run(project, source, cursor);
      this.audit("events.ingest", `${project}:${source}:${issues.length}`);
    })();
  }
  events(project?: string) {
    const sql = "SELECT id, project_id AS projectId, source, source_id AS sourceId, occurred_at AS occurredAt, received_at AS receivedAt, payload FROM events";
    return project ? this.db.query(`${sql} WHERE project_id=? ORDER BY received_at, id`).all(project) : this.db.query(`${sql} ORDER BY received_at, id`).all();
  }
  approvals() { return this.db.query("SELECT id, project_id AS projectId, action, state, created_at AS createdAt FROM approvals ORDER BY created_at, id").all(); }
  requestApproval(project: string, action: string): string {
    const id = crypto.randomUUID();
    this.db.transaction(() => {
      const record = this.project(project);
      if (!record || record.state === "archived") throw new Error("Project must exist and not be archived");
      this.db.query("INSERT INTO approvals VALUES (?, ?, ?, 'pending', ?)").run(id, project, action, new Date().toISOString());
      this.audit("approval.request", id);
    }).immediate();
    return id;
  }
  resolveApproval(id: string, decision: "approved" | "rejected") {
    this.db.transaction(() => {
      const result = this.db.query("UPDATE approvals SET state=? WHERE id=? AND state='pending'").run(decision, id);
      if (!result.changes) throw new Error("Pending approval not found");
      this.audit(`approval.${decision}`, id);
    }).immediate();
  }
  auditLog() { return this.db.query("SELECT id, timestamp, action, detail FROM audit_log ORDER BY id").all(); }
  resolveDependency(id: string) {
    this.db.transaction(() => {
      const result = this.db.query("UPDATE dependencies SET state='resolved' WHERE id=? AND state='open'").run(id);
      if (!result.changes) throw new Error("Open dependency not found");
      this.audit("dependency.resolve", id);
    })();
  }
}
function crossProjectAllowed(manifest: string): boolean {
  const value: unknown = JSON.parse(manifest);
  return typeof value === "object" && value !== null && "spec" in value && typeof value.spec === "object" && value.spec !== null && "policies" in value.spec && typeof value.spec.policies === "object" && value.spec.policies !== null && "allowCrossProjectAccess" in value.spec.policies && value.spec.policies.allowCrossProjectAccess === true;
}
