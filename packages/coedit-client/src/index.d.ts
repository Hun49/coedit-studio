export type ProjectPhase =
  | "intake"
  | "brief_pending"
  | "production"
  | "preview_pending"
  | "final_render"
  | "qa_pending"
  | "delivered";

export interface ProjectFileItem {
  name: string;
  bucket: "inputs" | "working" | "preview" | "outputs";
  kind: "video" | "image" | "audio" | "3d" | "text" | "unsupported";
  sizeBytes: number;
  mtimeMs: number;
  path: string;
  relPath: string;
}

export interface ProjectSummary {
  slug: string;
  title: string;
  phase: ProjectPhase;
  user_prompt: string;
  brief_approved: boolean;
  midway_preview_approved: boolean;
  qa_verified: boolean;
  created_at_ms: number;
  updated_at_ms: number;
  messageCount: number;
  inputsCount: number;
  previewsCount: number;
  outputsCount: number;
  latestThumbTarget: { bucket: string; name: string; kind: string } | null;
  projectDir: string;
}

export interface ProjectMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  attachments: Array<{ name: string; relPath?: string; kind?: string }>;
  tools: Array<{
    stepIndex?: number | null;
    state?: string;
    name: string;
    parameters?: Record<string, unknown>;
    output?: unknown;
    error?: unknown;
    durationSeconds?: number | null;
  }>;
  subagents: Array<{
    typeName: string;
    role: string;
    conversationId?: string | null;
    state?: string;
  }>;
  callout?: { tone: string; kind: string; appName?: string; message: string } | null;
  status: "done" | "error" | "streaming" | "interrupted";
  createdAtMs: number;
}

export interface ProjectDetail {
  slug: string;
  title: string;
  projectDir: string;
  state: Record<string, unknown>;
  brief: Record<string, unknown> | null;
  qaReport: string;
  messages: ProjectMessage[];
  files: {
    inputs: ProjectFileItem[];
    working: ProjectFileItem[];
    preview: ProjectFileItem[];
    outputs: ProjectFileItem[];
  };
}

export interface CreativeAppInfo {
  id: string;
  label: string;
  category: string;
  installed: boolean;
  executable: string | null;
  tier: string;
  builtin: boolean;
  controllable: boolean;
}

export interface CliAgentInfo {
  id: "agy" | "claude" | "opencode" | "codex" | "gemini";
  label: string;
  installed: boolean;
  executable: string | null;
}

export interface OnboardingDetection {
  ok: boolean;
  status: "ready" | "ready_with_warnings" | "blocked";
  platform: string;
  arch: string;
  coeditRoot: string;
  cliAgents: CliAgentInfo[];
  runtimes: Record<string, string | boolean | null>;
  providers?: Record<string, boolean>;
  browser?: { opencodeBrowse: boolean; chromeDevtools: boolean; playwright: boolean };
  apps: CreativeAppInfo[];
  workspaceProfile: Record<string, unknown>;
}

export interface ToolingSnapshot {
  ok: boolean;
  coeditRoot?: string;
  servers: Array<{
    id: string;
    name: string;
    entrypoint: string;
    custom: boolean;
    status: string;
    toolsCount: number;
    tools: string[];
  }>;
  disabledServers?: string[];
  skillsCount: number;
  skills: Array<{ id: string; name: string; group: "CoEdit" | "Community"; path: string }>;
  domains: Array<{ id: string; label: string; description: string; skills: string[] }>;
  workers: Array<{ typeName: string; role: string; conversationId?: string | null; state: string; projectSlug: string }>;
  apps: CreativeAppInfo[];
  cliAgents: CliAgentInfo[];
  runtimes: Record<string, string | boolean | null>;
  providers?: Record<string, boolean>;
  browser?: { opencodeBrowse: boolean; chromeDevtools: boolean; playwright: boolean };
  toolchain?: Record<string, unknown>;
  uiLock: { locked: boolean; lock: Record<string, unknown> | null };
  qaState: { last_verified_ms?: number; last_passed_ms?: number; history: unknown[]; targets: Record<string, unknown> };
  consent: { grants: Record<string, { granted: boolean; scope?: string; note?: string; updated_at_ms?: number }> };
  profile: Record<string, unknown>;
  capabilityRequests?: Array<Record<string, unknown>>;
  installedCapabilities?: Array<Record<string, unknown>>;
}

export class CoEditClient {
  constructor(opts: { baseUrl: string; wsUrl?: string; token: string });
  readonly baseUrl: string;
  readonly wsUrl: string;
  readonly token: string;

  health(): Promise<{ ok: boolean; version: string; platform: string; coeditRoot: string; workers: unknown[] }>;
  diagnostics(): Promise<Record<string, unknown>>;
  detectEnvironment(opts?: { refresh?: boolean }): Promise<OnboardingDetection>;
  completeSetup(payload: {
    cliAgent?: string;
    coeditRoot?: string;
    autoApproveCliPermissions?: boolean;
    selectedApps?: CreativeAppInfo[];
    customApps?: CreativeAppInfo[];
    consents?: Record<string, boolean>;
    secrets?: Record<string, string>;
    tourCompleted?: boolean;
  }): Promise<{ ok: boolean; coeditRoot: string; profile?: Record<string, unknown>; queuedProvisioning: string[] }>;
  getTooling(): Promise<ToolingSnapshot>;
  setServerEnabled(serverName: string, enabled: boolean): Promise<{ ok: boolean; disabledServers: string[]; servers: ToolingSnapshot["servers"] }>;
  updateProfile(patch: { cliAgent?: string; autoApproveCliPermissions?: boolean; disabledServers?: string[] }): Promise<{ ok: boolean; profile: Record<string, unknown> }>;
  getProviders(): Promise<{ ok: boolean; providers: Record<string, boolean> }>;
  setProviders(secrets: Record<string, string>): Promise<{ ok: boolean; providers: Record<string, boolean> }>;
  getWorkspace(): Promise<{ ok: boolean; coeditRoot: string }>;
  switchWorkspace(coeditRoot: string): Promise<{ ok: boolean; coeditRoot: string }>;
  getConsent(): Promise<{ ok: boolean; grants: Record<string, { granted: boolean }> }>;
  setConsent(appName: string, granted: boolean, note?: string): Promise<{ ok: boolean; grants: Record<string, unknown> }>;
  getToolchain(): Promise<Record<string, unknown>>;
  installToolchain(opts?: { targets?: string[]; grantToolchainConsent?: boolean; wait?: boolean; force?: boolean }): Promise<Record<string, unknown>>;
  updateToolchain(opts?: { targets?: string[]; wait?: boolean }): Promise<Record<string, unknown>>;
  getCapabilities(): Promise<{ ok: boolean; requests: unknown[]; installed: unknown[]; catalog: unknown }>;
  requestCapability(payload: { kind: string; name: string; source: string; reason: string; destination?: string; license_note?: string }): Promise<Record<string, unknown>>;
  decideCapability(id: string, decision: "approve" | "deny", opts?: { slug?: string; notifyAgent?: boolean; trustConfirmed?: boolean }): Promise<Record<string, unknown>>;
  releaseUiLock(opts?: { force?: boolean }): Promise<{ ok: boolean }>;
  listProjects(): Promise<{ ok: boolean; projects: ProjectSummary[] }>;
  createProject(opts?: { name?: string; prompt?: string; uniqueSuffix?: boolean }): Promise<{ ok: boolean; project: ProjectDetail }>;
  getProject(slug: string): Promise<{ ok: boolean; project: ProjectDetail; session: Record<string, unknown> }>;
  renameProject(slug: string, title: string): Promise<{ ok: boolean; project: ProjectDetail }>;
  deleteProject(slug: string): Promise<{ ok: boolean; deleted: string }>;
  importPaths(slug: string, filePaths: string[]): Promise<{ ok: boolean; accepted: ProjectFileItem[]; rejected: Array<{ name?: string; reason: string }> }>;
  uploadFiles(slug: string, files: File[] | FileList): Promise<{ ok: boolean; accepted: ProjectFileItem[]; rejected: Array<{ name?: string; reason: string }> }>;
  mediaUrl(slug: string, bucket: string, name: string): string;
  thumbUrl(slug: string, bucket: string, name: string): string;
  sendChat(slug: string, opts: { prompt: string; driver?: string; attachments?: unknown[]; mode?: "steer" | "queue" }): Promise<{ ok: boolean; streaming?: boolean; queued?: boolean; interruptedForSteer?: boolean }>;
  abortChat(slug: string): Promise<{ ok: boolean; aborted: boolean }>;
  updateCheckpoint(slug: string, opts: { checkpoint: string; approved?: boolean; artifactPaths?: string[] | null; notes?: string; notifyAgent?: boolean }): Promise<Record<string, unknown>>;
  reviseProject(slug: string, opts?: { scope?: "edit_only" | "full_rescript"; reason?: string; archivePrevious?: boolean; notifyAgent?: boolean }): Promise<Record<string, unknown>>;
  runShell(slug: string, command: string): Promise<{ ok: boolean; runId?: string; error?: string }>;
  stopShell(slug: string, runId: string): Promise<{ ok: boolean }>;
  on(eventName: string, handler: (data: unknown, meta: { event: string; ts: number }) => void): () => void;
  onAny(handler: (payload: { event: string; data: unknown; ts: number }) => void): () => void;
  connectEvents(WebSocketImpl?: typeof WebSocket): void;
  disconnectEvents(): void;
}
