# Pod

Pod is a local-first coordination layer for projects and agents. The draft [specification](SPEC.md) describes Atlas, project orchestrators, Beat, workers, and an Orca-backed execution runtime. The current implementation is an early local foundation: it validates and registers project manifests, stores project records, messages and dependencies in SQLite, and exposes them through a Bun CLI.

Pod does not yet deploy projects or run agents. The loopback gateway supports scoped project reads and message send and acknowledgment. Automatic monitoring, durable event delivery, and enforced human approval gates are not implemented. A one-shot GitHub issue poller is available. The CLI is a trusted local human interface, not an authenticated agent interface. Orca support is being investigated; registering a project does not provision an Orca resource.

## Getting started

Install [Bun](https://bun.sh), then run:

```sh
bun install
bun run src/cli.ts --help
bun run src/cli.ts project plan projects/examples/example.yaml
bun run src/cli.ts project register projects/examples/example.yaml
bun run src/cli.ts projects list
bun run src/cli.ts project status example-project
bun run src/cli.ts status
```

Run `bun run src/cli.ts --help` for a command overview.

The example is a draft manifest, with a placeholder repository and credential reference. The current validator checks the API version, kind, project identity, orchestrator fields, execution limits, policies, and desired lifecycle state. It does not validate credentials or provision resources. Registration stores the manifest as a draft; registering the same ID updates its stored manifest without creating another project. `project deploy` returns an error until provisioning and its approval gate are implemented.

Commands return JSON, and `--json` is accepted. Errors go to standard error and return a nonzero exit code. Use `--help` for the command list. The package also declares `pod` as an executable when installed with Bun.

## GitHub issue polling

After registering a manifest that lists a repository under `spec.integrations.github.repositories`, run `bun run src/cli.ts beat poll <project-id> <owner/repo>` to poll its issues once. Set `GITHUB_TOKEN` if the repository requires authentication. `bun run src/cli.ts events list [project-id]` shows stored issue events. `beat tick` performs one due-source pass for active projects; it does not run automatically. The poller persists a cursor and deduplicates issue updates; it does not route events to an orchestrator. The example repository is a placeholder.

`bun run src/cli.ts doctor` reports the local Orca runtime's health and detected adapter support. `bun run src/cli.ts orca projects` lists durable Orca project identities without registering them in Pod.

## Local gateway

The gateway listens only on `127.0.0.1`. It requires an owner-only JSON config file with unique bearer tokens and explicit project scopes. Generate a private example configuration and start it with the same `POD_DB` used for registration:

```sh
umask 077
mkdir -p ~/.pod
python3 -c 'import json,secrets; print(json.dumps({"principals":[{"id":"example-project","role":"project","projects":["example-project"],"token":secrets.token_urlsafe(32)}]},indent=2))' > ~/.pod/gateway.json
bun run src/cli.ts gateway serve ~/.pod/gateway.json 8787
```

The generated token is in the private config file. Send it as `Authorization: Bearer <token>`. `GET /v1/health` is public; authenticated `GET /v1/projects`, `GET /v1/projects/<id>`, and `GET /v1/projects/<id>/status` return scoped summaries. A project principal can read `GET /v1/agents/<its-project-id>/inbox`, send `POST /v1/messages` with JSON `{"to":"project-id","subject":"...","body":"..."}`, and acknowledge a received message with `POST /v1/messages/<id>/ack`. The gateway derives the sender and recipient identity from the token, and both project manifests must allow cross-project access. An `atlas` principal can read explicitly scoped project summaries but cannot send or read project inboxes. Tokens must contain at least 32 URL-safe characters and be unique; config changes require restart. Protect the config and local database from other users. These endpoints cover only a subset of the spec; there is no network-facing deployment.

## MCP

The same gateway command also serves stateless Streamable HTTP MCP at `http://127.0.0.1:8787/mcp`. Configure your MCP client to send the same `Authorization: Bearer <token>` header on every request. Requests with an Origin header are accepted only when it exactly matches the gateway's loopback origin; the HTTP Host must also match `127.0.0.1` and its listening port. Requests without an Origin are supported for local non-browser clients.

The MCP tools are `pod_list_projects`, `pod_get_project`, and, for project principals, `pod_get_inbox`, `pod_send_message`, and `pod_ack_message`. The corresponding `fleet_*` names remain available as aliases. They use the same authorization and policy checks as the gateway endpoints. MCP is stateless and supports only this subset; provisioning, approvals, dependencies, and status publishing are not exposed. Do not expose this local bearer-token service to an untrusted network.

## Local coordination

`messages send <from> <to> <subject> <body>` creates a pending message between registered projects; `messages list [project]` lists messages and `messages ack <id> <recipient>` acknowledges one. `dependencies create <project> <depends-on> <description>`, `dependencies list`, and `dependencies resolve <id>` maintain project dependencies. Cross-project messages and dependencies require `allowCrossProjectAccess: true` in both registered manifests. This policy check is not caller authentication or a security boundary.

`approvals request <project> <action>`, `approvals list`, and `approvals resolve <id> <approved|rejected>` record local decisions, and `audit list` displays local audit records. These records do not authorize deployment or other external actions.

`project pause`, `project resume`, and `project archive` update stored lifecycle state subject to state checks. Deployment is unavailable, so registering a draft alone does not make an active project. These commands do not control external processes.

SQLite state uses `POD_DB` when set, followed by the legacy `FLEET_DB`. Without either variable, Pod uses an existing `~/.pod/pod.sqlite`, then an existing `~/.fleet/fleet.sqlite`, or creates `~/.pod/pod.sqlite` if neither exists. Existing `fleet/v1alpha1` manifests remain valid; new manifests should use `pod/v1alpha1`. Messages and project records persist across CLI invocations. Protect the local database from other users.

## Development

```sh
bun run typecheck
bun test
```

The POC in the specification also requires actual Orca provisioning and execution, live issue detection validation, independent monitoring, authorization, complete restart recovery, and an Atlas briefing. These remain unverified until their corresponding integrations and end-to-end workflows exist. The spec's Node.js/pnpm stack is a proposed default; this repository uses Bun and TypeScript.
