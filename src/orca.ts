import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';

const execFileAsync = promisify(execFile);

export type OrcaStatusRunner = () => Promise<string>;
export type OrcaCommandRunner = (args: readonly string[]) => Promise<string>;
export type OrcaOperation = 'provisionProject' | 'ensureBot' | 'invokeBot' | 'ensureTask' | 'dispatchWorker' | 'ensureAutomation' | 'getExecutionStatus' | 'cancelExecution';

export class OrcaAdapterError extends Error {
  constructor(public readonly code: 'unavailable' | 'invalid_response' | 'unsupported', message: string) {
    super(message);
    this.name = 'OrcaAdapterError';
  }
}

export interface OrcaHealth {
  appRunning: boolean;
  runtimeState: string;
  reachable: boolean;
  appVersion?: string;
  runtimeCapabilities: string[];
}

const unsupported: OrcaOperation[] = ['provisionProject', 'ensureBot', 'invokeBot', 'ensureTask', 'dispatchWorker', 'ensureAutomation', 'getExecutionStatus', 'cancelExecution'];

async function defaultRunner(): Promise<string> {
  // Do not invoke a shell or accept caller-supplied commands.
  const { stdout } = await execFileAsync(process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca'), ['status', '--json'], { timeout: 10_000, maxBuffer: 1024 * 1024 });
  return stdout;
}

async function defaultCommandRunner(args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(process.env.ORCA_CLI_COMMAND || (process.env.ORCA_DEV_REPO_ROOT ? 'orca-dev' : process.platform === 'linux' ? 'orca-ide' : 'orca'), [...args], { timeout: 30_000, maxBuffer: 1024 * 1024 });
  return stdout;
}

export interface OrcaNativeConfig {
  /** Existing local run and caller; authorization is enforced by the caller. */
  runId: string;
  caller: string;
  /** An explicit existing worktree selector, never current or a new worktree. */
  worktree: string;
  agent: string;
  model: string;
  executor?: OrcaCommandRunner;
}

export interface OrcaNativeReceipt { ok: true; result: Record<string, unknown> }
export interface OrcaProject { id: string; name: string }

function required(value: string, name: string, limit = 512, multiline = false): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.startsWith('-') || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/ : /[\u0000-\u001f]/).test(value)) throw new Error(`Invalid ${name}`);
  return value;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class OrcaAdapter {
  constructor(private readonly runStatus: OrcaStatusRunner = defaultRunner, private readonly native?: OrcaNativeConfig, private readonly runProjectList: OrcaStatusRunner = async () => defaultCommandRunner(['project', 'list', '--environment', 'local', '--json'])) {}

  async health(): Promise<OrcaHealth> {
    let output: string;
    try { output = await this.runStatus(); } catch (error) {
      throw new OrcaAdapterError('unavailable', `Orca status failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    let response: unknown;
    try { response = JSON.parse(output); } catch {
      throw new OrcaAdapterError('invalid_response', 'Orca status returned invalid JSON');
    }
    if (!record(response) || response.ok !== true || !record(response.result) || !record(response.result.app) || !record(response.result.runtime)) {
      throw new OrcaAdapterError('invalid_response', 'Orca status returned an unsuccessful or malformed response');
    }
    const { app, runtime } = response.result;
    if (typeof app.running !== 'boolean' || typeof runtime.state !== 'string' || typeof runtime.reachable !== 'boolean' || !Array.isArray(runtime.capabilities) || !runtime.capabilities.every((item: unknown) => typeof item === 'string')) {
      throw new OrcaAdapterError('invalid_response', 'Orca status is missing required readiness fields');
    }
    return { appRunning: app.running, runtimeState: runtime.state, reachable: runtime.reachable, ...(typeof runtime.appVersion === 'string' ? { appVersion: runtime.appVersion } : {}), runtimeCapabilities: runtime.capabilities as string[] };
  }

  async discoverCapabilities() {
    const health = await this.health();
    const adapter = Object.fromEntries(unsupported.map(name => [name, false])) as Record<OrcaOperation, boolean>;
    return { adapter: { health: true, discoverCapabilities: true, listProjects: true, ...adapter }, runtimeCapabilities: health.runtimeCapabilities, appVersion: health.appVersion };
  }

  async listProjects(): Promise<OrcaProject[]> {
    let output: string;
    try { output = await this.runProjectList(); } catch { throw new OrcaAdapterError('unavailable', 'Orca project listing failed'); }
    let response: unknown;
    try { response = JSON.parse(output); } catch { throw new OrcaAdapterError('invalid_response', 'Orca project listing returned invalid JSON'); }
    if (!record(response) || response.ok !== true || !record(response.result) || !Array.isArray(response.result.projects)) throw new OrcaAdapterError('invalid_response', 'Orca project listing returned an unsuccessful or malformed response');
    return response.result.projects.map((project: unknown) => {
      if (!record(project) || typeof project.id !== 'string' || !project.id.trim() || typeof project.displayName !== 'string' || !project.displayName.trim()) throw new OrcaAdapterError('invalid_response', 'Orca project listing contains a malformed project');
      return { id: project.id, name: project.displayName };
    });
  }

  private unsupported(operation: OrcaOperation): never {
    throw new OrcaAdapterError('unsupported', `Orca adapter operation ${operation} is not implemented or verified`);
  }

  private config(): OrcaNativeConfig {
    if (!this.native) throw new OrcaAdapterError('unsupported', 'Native Orca orchestration requires explicit configuration');
    const c = this.native;
    required(c.runId, 'run ID'); required(c.caller, 'caller'); required(c.agent, 'agent'); required(c.model, 'model');
    const match = /^id:([^:]+)::(.+)$/.exec(c.worktree ?? '');
    if (!match || !isAbsolute(match[2])) throw new Error('An exact existing worktree id selector with an absolute path is required');
    required(c.worktree, 'worktree');
    return c;
  }

  private async nativeCall(args: string[]): Promise<OrcaNativeReceipt> {
    const config = this.config();
    let output: string;
    try { output = await (config.executor ?? defaultCommandRunner)(['orchestration', ...args, '--environment', 'local', '--json', '--full']); }
    catch { throw new OrcaAdapterError('unavailable', 'Orca command failed or its outcome is unknown; inspect Orca before retrying'); }
    let response: unknown;
    try { response = JSON.parse(output); } catch { throw new OrcaAdapterError('invalid_response', 'Orca returned invalid JSON; command outcome may be unknown'); }
    if (!record(response) || response.ok !== true || !record(response.result)) throw new OrcaAdapterError('invalid_response', 'Orca returned an unsuccessful or malformed response; command outcome may be unknown');
    return { ok: true, result: response.result };
  }

  /** Creates a task from trusted, approved text. This is not an idempotent ensure operation. */
  async createNativeTask(input: { title: string; spec: string; retryRequest?: string }): Promise<OrcaNativeReceipt> {
    const c = this.config();
    const args = ['task-create', '--task-title', required(input.title, 'title', 200), '--spec', required(input.spec, 'spec', 16384, true), '--run', c.runId, '--from', c.caller];
    if (input.retryRequest) args.push('--retry-request', required(input.retryRequest, 'retry request'));
    return this.nativeCall(args);
  }

  /** Starts an existing task in the configured worktree; never creates a worktree or runs setup. */
  async startNativeWorker(input: { taskId: string; retryRequest?: string }): Promise<OrcaNativeReceipt> {
    const c = this.config();
    const args = ['worker-start', '--task', required(input.taskId, 'task ID'), '--run', c.runId, '--from', c.caller, '--worktree', c.worktree, '--agent', c.agent, '--model', c.model];
    if (input.retryRequest) args.push('--retry-request', required(input.retryRequest, 'retry request'));
    return this.nativeCall(args);
  }

  async getNativeWorker(dispatchId: string): Promise<OrcaNativeReceipt> {
    return this.nativeCall(['worker-show', '--dispatch', required(dispatchId, 'dispatch ID')]);
  }

  async readNativeWorker(dispatchId: string, cursor?: string): Promise<OrcaNativeReceipt> {
    const args = ['worker-read', '--dispatch', required(dispatchId, 'dispatch ID'), '--source', 'auto', '--limit', '100'];
    if (cursor) args.push('--cursor', required(cursor, 'cursor'));
    return this.nativeCall(args);
  }

  provisionProject(): never { return this.unsupported('provisionProject'); }
  ensureBot(): never { return this.unsupported('ensureBot'); }
  invokeBot(): never { return this.unsupported('invokeBot'); }
  ensureTask(): never { return this.unsupported('ensureTask'); }
  dispatchWorker(): never { return this.unsupported('dispatchWorker'); }
  ensureAutomation(): never { return this.unsupported('ensureAutomation'); }
  getExecutionStatus(): never { return this.unsupported('getExecutionStatus'); }
  cancelExecution(): never { return this.unsupported('cancelExecution'); }
}
