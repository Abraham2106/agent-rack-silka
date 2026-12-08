/**
 * Silka Code Mode API v1.4.0 (compatible con 1.0.x–1.3.x)
 * @module silka
 */

export declare const SILKA_API_VERSION: '1.4.0';

export type SilkaErrorCode =
  | 'E_SYNTAX'
  | 'E_POLICY'
  | 'E_LIMIT'
  | 'E_SCOPE'
  | 'E_NOT_FOUND'
  | 'E_CONFLICT'
  | 'E_NOT_IMPLEMENTED'
  | 'E_HUB'
  | 'E_RUNTIME'
  | 'E_TASK_INVALID'
  | 'E_STALE';

export type AcceptCriterion =
  | { cmd: string }
  | { grep: { pattern: string; path: string; absent?: boolean } }
  | { file: { path: string; exists?: boolean } };

export interface TaskSpec {
  title: string;
  scope?: string | string[];
  deliver?: string;
  /** If missing, Silka infers from the worktree (verifySource: inferred). */
  verify?: string | string[];
  accept?: AcceptCriterion[];
  allowNoVerify?: boolean;
  /** Without this, a task that does not change any file retests the tab (BUG-09). */
  allowEmptyDiff?: boolean;
  maxRepairs?: number;
  agent?: string;
  model?: string;
  prompt?: string;
  workspace?: string;
  dependsOn?: string[];
  /**
   * worktree preparation commands (e.g. `npm ci`). If missing, Silka infers from the repo files.
   */
  setup?: string | string[];
  /**
   * `link` reuses `node_modules` from the repo when the log matches; `install` runs `setup` on the worktree.
   */
  setupMode?: 'link' | 'install';
}

export interface TaskEvidenceItem {
  kind: 'verify' | 'accept';
  ok: boolean;
  durationMs?: number;
  ref?: string | null;
  cmd?: string;
  exitCode?: number | null;
  type?: 'cmd' | 'grep' | 'file';
  pattern?: string;
  path?: string;
  detail?: string;
}

export interface DeliveryCard {
  id: string;
  gates: 'pass' | 'fail';
  evidence: TaskEvidenceItem[];
  verifySource?: 'declarado' | 'inferido' | 'ninguno';
  agentSays: string;
  agentSaysFrom?: 'agente';
  verify: { ok: boolean; ref?: string };
  risk: string;
  [key: string]: unknown;
}

export interface LaunchOptions {
  agent?: string;
  model?: string;
  workspace?: string;
  mode?: string;
  timeoutSeconds?: number;
  /**
   * With `worktree`, create `silka/<id>` and worktree branch isolated by task (F2) instead of sessions in the current workspace.
   */
  isolate?: 'worktree';
  /** Concurrent task limit when `isolate` is `worktree`. */
  maxConcurrentTasks?: number;
  /** With `isolate: 'worktree'`: if an id is of a discarded task, it replaces it (the old one is left as `<id>~reemplazada-<n>`). */
  replaceDiscarded?: boolean;
}

export interface WaitOptions {
  timeoutSeconds?: number;
}

export interface SendOptions {
  now?: boolean;
}

export interface SessionCard {
  sessionId: string;
  status: string;
  agentId?: string;
  summary?: string;
  workspace?: string;
  /** Number of turn completed or in progress (from the hub). */
  turn?: number;
  /** Last agent text on that turn (from session events). */
  lastMessage?: string;
  /** true if the turn ended without the agent's text. */
  noText?: boolean;
}

export interface StateSummary {
  text: string;
}

export interface AgentInfo {
  agentId: string;
  agentName?: string;
  status?: string;
}

export interface ModelInfo {
  agent: string;
  id: string;
  name?: string;
}

export interface PlanWaveStatus {
  index: number;
  status: string;
  taskIds: string[];
  tasks: Array<{ id: string; state: string; wave: number; mergeCommit: string | null; blockedReason: string | null }>;
  evidence: TaskEvidenceItem[] | null;
  culpritTaskId: string | null;
  waveCard: Record<string, unknown> | null;
  blockedReason: string | null;
  mergeCommits: Array<{ taskId: string; commit: string; at?: string }>;
  passedAtCommit: string | null;
}

export interface PlanStatus {
  id: string;
  integration: { verify?: string[]; accept?: AcceptCriterion[]; maxRepairs?: number; verifySource?: string } | null;
  destBaseline: string | null;
  waves: PlanWaveStatus[];
}

export interface SilkaPlan {
  /**
   * Build a plan from a task file (F2).
   */
  fromFile(path: string): Promise<TaskSpec[]>;
  /**
   * Build a plan from a list in memory.
   */
  fromList(items: TaskSpec[]): Promise<TaskSpec[]>;
  /** State of waves and integration (I). */
  status(planId: string): Promise<PlanStatus>;
}

export interface SilkaState {
  /** Resumen compacto del workspace actual. */
  summary(): Promise<StateSummary>;
  /** Changes recorded from an ISO date. */
  changes(since?: string): Promise<string>;
  /** It notes a project decision. */
  decide(text: string): Promise<string>;
}

export type MemoryType = 'decisión' | 'aprendizaje' | 'preferencia';
export type MemoryStatus = 'vigente' | 'pendiente' | 'vencida' | 'reemplazada';

export interface MemoryEntry {
  id: string;
  at: string;
  author: string;
  type: MemoryType;
  text: string;
  /** Routes or areas to which the entry applies (`*` = global). */
  tags: string[];
  source: string;
  status: MemoryStatus;
}

export interface SilkaMemory {
  /** Memory inputs (by default in force and pending). */
  list(opts?: { all?: boolean; scope?: string }): Promise<MemoryEntry[]>;
  /** Add a valid entry with range tags. */
  add(entry: { type: MemoryType; text: string; tags?: string[] }): Promise<MemoryEntry>;
  /** Confirma una propuesta pendiente (pasa a vigente). */
  confirm(id: string): Promise<MemoryEntry>;
  /** Mark an entry as defeated (not deleted). */
  expire(id: string): Promise<MemoryEntry>;
  /** It replaces one entry: the new entry in force and the previous one marked as replaced. */
  replace(id: string, text: string): Promise<MemoryEntry>;
}

export interface SilkaAgents {
  /** Agents available in the hub. */
  list(): Promise<AgentInfo[]>;
  /** Models supported for an agent. */
  models(agent: string): Promise<ModelInfo[]>;
  /** Statistics of use (F5). */
  stats(agent: string, model: string): Promise<Record<string, unknown>>;
}

export interface SilkaReview {
  inbox(): Promise<unknown[]>;
  approve(id: string): Promise<void>;
  reject(id: string, note: string): Promise<void>;
  discard(id: string): Promise<void>;
}

export interface SilkaMerge {
  queue(): Promise<unknown[]>;
  status(id: string): Promise<unknown>;
}

export interface SilkaWorkspace {
  /**
   * Throw a `run` from the recipe (silka.json) in the worktree of the task. `runMode: exclusive`
   * is rejected if another `run` is already running from the repo.
   */
  run(taskId: string, name: string): Promise<{ name: string; pid: number; command: string; startedAt: string }>;
  /** It stops one or all `run` of the task, with its process tree. */
  stop(taskId: string, name?: string): Promise<unknown>;
  /** Status of the `run` task (alive or not). */
  runs(taskId: string): Promise<unknown[]>;
  /**
   * Close the task: stop your `run`, corre el `archive` from the recipe and remove the worktree.
   * Only the task itself can use it (SEC-16).
   */
  archive(taskId: string): Promise<unknown>;
}

export interface Silka {
  plan: SilkaPlan;
  state: SilkaState;
  memory: SilkaMemory;
  agents: SilkaAgents;
  review: SilkaReview;
  merge: SilkaMerge;
  workspace: SilkaWorkspace;

  /**
   * Launch one or more tasks in the hub (background sessions).
   * With `isolate: 'worktree'` returns the newly created tasks (`planificada` state, with its
   * worktree and without `sessionId` yet): the hub prepares the worktree, and starts the agent in seconds.
   */
  launch(planOrTask: TaskSpec | TaskSpec[], opts?: LaunchOptions): Promise<SessionCard | SessionCard[]>;

  /**
   * Wait till a session is over.
   */
  wait(id: string, opts?: WaitOptions): Promise<SessionCard>;

  /**
   * Wait for several sessions; the bridge solves the long wait.
   */
  waitAll(ids: string[], opts?: WaitOptions): Promise<SessionCard[]>;

  /** Current status of a meeting. */
  status(id: string): Promise<SessionCard>;

  /** Delivery sheet (F2). */
  card(id: string): Promise<DeliveryCard>;

  /**
   * Recupera una referencia emitida por Silka (`out:<id>`, etc.).
   */
  get(ref: string): Promise<unknown>;

  /** Send text to a session (tail or immediately with now). */
  send(id: string, text: string, opts?: SendOptions): Promise<string>;

  /** Cancel a session at the hub. */
  cancel(id: string): Promise<SessionCard>;
}

export declare const silka: Silka;