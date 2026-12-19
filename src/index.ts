/**
 * @vibecontrols/vibe-plugin-session-tmux
 *
 * Tmux + ttyd session provider plugin for VibeControls Agent.
 * Implements the full SessionProvider interface (23 methods) using tmux for
 * terminal session management and ttyd for browser-accessible web terminals.
 *
 * Migrated to consume @vibecontrols/plugin-sdk@2026.509.1 — inline contract
 * stubs and subprocess/storage helpers replaced by SDK imports.
 */

import { readFileSync } from "node:fs";
import { Elysia } from "elysia";
import {
  applyTmuxSessionEnvironment,
  buildTmuxEnvWrapperArgs,
  sanitizeSessionEnvironment,
  writeSelfUnlinkingEnvFile,
} from "./env-security.js";
import type {
  HostServices,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk/contract";
import { createLifecycleHooks } from "@vibecontrols/plugin-sdk/lifecycle";
import { TypedStore } from "@vibecontrols/plugin-sdk/storage";
import {
  findAvailablePort,
  gracefulKill,
  isProcessAlive,
  sleep,
} from "@vibecontrols/plugin-sdk/subprocess";
import { BoundLogger } from "@vibecontrols/plugin-sdk/log";
import { TelemetryEmitter } from "@vibecontrols/plugin-sdk/telemetry";
import { ProviderRegistry } from "@vibecontrols/plugin-sdk/providers";
import {
  installBinary,
  resolveBinary,
  type BinaryDownload,
  type ToolPlatform,
} from "@vibecontrols/plugin-sdk/install";

// ---------------------------------------------------------------------------
// Plugin-local types (session domain — not part of SDK contract)
// ---------------------------------------------------------------------------

type SessionStatus = "active" | "inactive" | "terminated" | "error";

interface SessionConfig {
  /** Optional external ID (e.g. backend UUID). If provided the plugin uses it instead of generating one. */
  id?: string;
  name: string;
  command?: string;
  workingDirectory?: string;
  environment?: Record<string, string>;
  shell?: string;
  size?: { cols: number; rows: number };
  projectId?: string;
  /** Optional provider-native session name. See manager docs. */
  externalName?: string;
}

interface SessionInfo {
  id: string;
  name: string;
  status: SessionStatus;
  provider: string;
  command?: string;
  workingDirectory?: string;
  pid?: number;
  projectId?: string;
  createdAt: string;
  updatedAt?: string;
  terminal?: TerminalInfo;
  metadata?: Record<string, unknown>;
}

interface TerminalInfo {
  url: string;
  port: number;
  pid: number;
  /**
   * Loopback host the terminal server (ttyd) listens on. The agent's terminal
   * proxy connects here so it never has to assume a backend. ttyd binds to
   * 127.0.0.1.
   */
  host?: string;
  /**
   * WebSocket path ttyd exposes for the live PTY stream. The agent proxies the
   * browser WS to `ws://{host}:{port}{wsPath}` without hardcoding the backend.
   * ttyd serves the PTY at `/ws`.
   */
  wsPath?: string;
  /**
   * WebSocket subprotocols ttyd negotiates. The agent forwards these verbatim,
   * so it never hardcodes a provider-specific subprotocol. ttyd uses `["tty"]`.
   */
  subprotocols?: string[];
}

/**
 * ttyd (tsl0922/ttyd) ships raw static binaries on its GitHub releases for
 * Linux (x86_64 / aarch64) and Windows. There is NO static macOS binary, so
 * darwin-* is deliberately omitted — `installBinary` throws there and the
 * `/prereqs/install` handler falls back to the manual `brew install ttyd`
 * instruction.
 */
const TTYD_DOWNLOADS: Partial<Record<ToolPlatform, BinaryDownload>> = {
  "linux-x64": {
    url: "https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.x86_64",
    archive: "raw",
  },
  "linux-arm64": {
    url: "https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.aarch64",
    archive: "raw",
  },
  "win32-x64": {
    url: "https://github.com/tsl0922/ttyd/releases/latest/download/ttyd.win32.exe",
    archive: "raw",
  },
};

/**
 * Resolve or install the ttyd binary path. Prefers the provider-managed cache
 * (absolute path, immune to the PATH snapshot `Bun.which` takes at process
 * start — the reason a freshly-downloaded ttyd was invisible to the running
 * daemon), then PATH, and otherwise auto-downloads the static binary into the
 * agent cache. This plugin OWNS ttyd: terminal startup must never fall back to
 * a bare `ttyd`/`ttyd.exe` name, because Bun then surfaces an opaque
 * "Executable not found in $PATH" ENOENT only AFTER the session was created on
 * the agent — which the backend reports to the UI as a generic 500. Resolving
 * (and installing if missing) up front makes the failure recoverable and the
 * error message actionable. Mirrors the wezterm provider's `ensureTtydBinary`.
 */
async function ensureTtydBinary(log?: BoundLogger): Promise<string> {
  const existing = resolveBinary("ttyd");
  if (existing) return existing;

  log?.info("ttyd not found — attempting auto-install");
  try {
    const installed = await installBinary({
      name: "ttyd",
      downloads: TTYD_DOWNLOADS,
      versionMatcher: "ttyd version",
      log: {
        info: (msg) => log?.info(msg),
        warn: (msg) => log?.warn(msg),
        error: (msg) => log?.error(msg),
      },
    });
    log?.info("ttyd auto-installed", { path: installed });
    return installed;
  } catch (err) {
    const cause = err instanceof Error ? err.message : String(err);
    throw new Error(
      `ttyd is not available and auto-install failed. ${ttydManualInstall()}. Cause: ${cause}`,
      { cause: err },
    );
  }
}

/** The loopback host ttyd binds to — the agent's terminal proxy connects here. */
const TTYD_HOST = "127.0.0.1";
/** WebSocket path ttyd serves the live PTY at. */
const TTYD_WS_PATH = "/ws";
/** WebSocket subprotocol ttyd negotiates for the PTY stream. */
const TTYD_SUBPROTOCOLS: readonly string[] = ["tty"];

const WILDCARD_BIND_HOSTS = new Set(["", "0.0.0.0", "::", "[::]", "*"]);

function validateTtydCredential(credential: string): string {
  if (/[\s\r\n\0]/.test(credential)) {
    throw new Error(
      "ttyd credential must not contain whitespace or control characters",
    );
  }
  const sep = credential.indexOf(":");
  if (sep <= 0 || sep === credential.length - 1) {
    throw new Error("ttyd credential must be formatted as username:password");
  }
  return credential;
}

/**
 * Build hardened ttyd argv bound explicitly to loopback (`-i 127.0.0.1`).
 * Rejects wildcard bind hosts and attaches `-c user:pass` when a credential
 * is configured explicitly or via `VIBE_TTYD_CREDENTIAL`.
 */
export function buildTtydArgs(
  ttydCmd: string,
  port: number,
  targetArgs: readonly string[],
  options?: { host?: string; credential?: string },
): string[] {
  const host = (options?.host ?? TTYD_HOST).trim();
  if (WILDCARD_BIND_HOSTS.has(host)) {
    throw new Error(`Refusing to bind ttyd to wildcard host "${host}"`);
  }
  const args: string[] = [ttydCmd, "-i", host];
  const credential = options?.credential ?? process.env.VIBE_TTYD_CREDENTIAL;
  if (credential && credential.length > 0) {
    args.push("-c", validateTtydCredential(credential));
  }
  args.push(
    "-t",
    "fontSize=14",
    "-t",
    `theme={"background":"#1e1e1e","foreground":"#cccccc"}`,
    "-t",
    "macOptionClickForcesSelection=true",
    "-t",
    "rightClickSelectsWord=true",
    "-t",
    "scrollback=10000",
    "--writable",
    "--port",
    String(port),
    ...targetArgs,
  );
  return args;
}

interface HealthCheckResult {
  ok: boolean;
  sessions: number;
  terminals: number;
  message?: string;
}

interface SystemSessionInfo {
  id: string;
  name: string;
  windows: number;
  attached: boolean;
  createdAt?: string;
}

interface SystemTerminalInfo {
  pid: number;
  port: number;
  sessionId?: string;
}

interface SessionProvider {
  readonly name: string;
  create(config: SessionConfig): Promise<SessionInfo>;
  terminate(sessionId: string): Promise<void>;
  getInfo(sessionId: string): Promise<SessionInfo | null>;
  list(): Promise<SessionInfo[]>;
  sendCommand(sessionId: string, command: string): Promise<void>;
  sendKeys(sessionId: string, keys: string): Promise<void>;
  sendInterrupt(sessionId: string): Promise<void>;
  captureOutput(sessionId: string): Promise<string>;
  rename(sessionId: string, newName: string): Promise<void>;
  toggleMouse(sessionId: string): Promise<boolean>;
  getTerminationStatus(
    sessionId: string,
  ): Promise<{ terminated: boolean; exists: boolean }>;
  getTerminalInfo(sessionId: string): Promise<TerminalInfo | null>;
  startTerminal(sessionId: string, port?: number): Promise<TerminalInfo>;
  stopTerminal(sessionId: string): Promise<void>;
  listSystemSessions(): Promise<SystemSessionInfo[]>;
  listSystemTerminals(): Promise<SystemTerminalInfo[]>;
  bulkKillSystemSessions(
    sessionIds: string[],
  ): Promise<{ killed: number; failed: number }>;
  bulkKillSystemTerminals(
    pids: number[],
  ): Promise<{ killed: number; failed: number }>;
  healthCheck(): Promise<HealthCheckResult>;
  getSessionsByProject(projectId: string): Promise<SessionInfo[]>;
  cleanup(): Promise<{ cleaned: number }>;

  // Core agent interface aliases (routes use these names)
  get(sessionId: string): Promise<SessionInfo | null>;
  kill(sessionId: string): Promise<void>;
  interrupt(sessionId: string): Promise<void>;
  capture(
    sessionId: string,
    options?: { lines?: number; pane?: string },
  ): Promise<string>;
  resize(sessionId: string, cols: number, rows: number): Promise<void>;
  listSystem(): Promise<SystemSessionInfo[]>;
  killSystem(sessionId: string): Promise<void>;
  killSystemTerminal(pid: number): Promise<void>;

  // Optional capability & extended capture methods
  getCapabilities?(): SessionProviderCapabilities;
  getScrollback?(sessionId: string, lines: number): Promise<string>;
  searchOutput?(
    sessionId: string,
    pattern: string,
  ): Promise<Array<{ line: number; content: string }>>;

  // Optional orphan discovery / adoption (daemon-backed providers)
  discoverOrphans?(): Promise<OrphanSessionInfo[]>;
  adopt?(externalName: string, displayName?: string): Promise<SessionInfo>;
}

interface OrphanSessionInfo {
  externalName: string;
  provider: string;
  windows: number;
  attached: boolean;
  createdAt?: string;
}

interface SessionProviderCapabilities {
  provider: string;
  features: {
    mouse: boolean;
    resize: boolean;
    capture: boolean;
    webTerminal: boolean;
    splitPanes: boolean;
    tabs: boolean;
    scrollback: boolean;
    clipboard: boolean;
    search: boolean;
  };
  platform: string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PLUGIN_NAME = "session-tmux";
function readPackageVersion(): string {
  try {
    const pkgPath = new URL("../package.json", import.meta.url);
    const parsed = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    /* fallback below if package.json is unavailable */
  }
  return "0.0.0";
}

const PLUGIN_VERSION = readPackageVersion();
const PROVIDER_NAME = "session-tmux";
const STORAGE_NAMESPACE = "session-tmux";
const STORAGE_KEY_SESSIONS = "sessions";
const STORAGE_KEY_TERMINALS = "terminals";
const TTYD_BASE_PORT = 7681;
const TTYD_PORT_RANGE = 200;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Generate a short random hex ID (8 chars) for session identifiers.
 */
function generateId(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Execute a tmux command and return its stdout. Throws on non-zero exit.
 */
function tmuxExec(args: string[]): string {
  const result = Bun.spawnSync(["tmux", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
  });
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim();
    throw new Error(`tmux exited with code ${result.exitCode}: ${stderr}`);
  }
  return result.stdout.toString("utf-8").trimEnd();
}

/**
 * Execute a tmux command, returning true on success, false on failure.
 * Does not throw.
 */
function tmuxExecSilent(args: string[]): boolean {
  try {
    const result = Bun.spawnSync(["tmux", ...args], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Apply the terminal interaction defaults to a freshly created or adopted
 * tmux session. Centralised (and exported for tests) so every create path
 * — auto-named, explicit-name, adopt — stays in sync instead of drifting.
 *
 * Mouse mode is deliberately left **off**. With `mouse on`, the browser
 * terminal (ttyd/xterm.js) hands every drag to tmux, which drops the pane
 * into copy-mode — the user sees the "SCROLL MODE — press Esc or q" banner,
 * the drag does not visibly highlight, and a mouse copy/paste is impossible
 * without holding Shift. With `mouse off`, xterm.js owns the mouse at the
 * shell prompt: a plain click-drag does a native selection that copies with
 * Cmd/Ctrl+C and pastes with the browser — the iTerm2-style behaviour users
 * expect. tmux still forwards the mouse to a full-screen pane app that
 * requests it (claude, vim, htop, less), so those keep their own click and
 * wheel scroll. Users who specifically want tmux's own wheel-scroll-into-
 * history back can flip it per session via `toggleMouse()`.
 *
 * The OSC-52 clipboard bridge, the copy-mode drag-end bindings, and the
 * scroll-mode banner only take effect once mouse mode is toggled on, but we
 * configure them here (idempotently) so that path stays ergonomic too.
 *
 * `exec` is injectable so tests can capture the issued commands; it defaults
 * to the real (non-throwing) tmux runner.
 */
export function applyTmuxSessionDefaults(
  sessionName: string,
  exec: (args: string[]) => boolean = tmuxExecSilent,
): void {
  // Native browser selection by default — see the doc comment for rationale.
  exec(["set", "-t", sessionName, "mouse", "off"]);

  // Clipboard / copy-paste ergonomics for the mouse-on path (iTerm2-style).
  //
  // When a user toggles `mouse on`, dragging selects in tmux copy-mode rather
  // than the browser's native selection. To make that selection usable as a
  // copy — and to stop the drag from leaving the pane "stuck" in copy-mode —
  // we (a) turn on tmux's OSC-52 clipboard bridge so a copy reaches the
  // browser clipboard through ttyd, and (b) bind mouse-drag-end (both vi and
  // emacs copy-mode tables) to copy-the-selection-and-exit. `set-clipboard` is
  // session-scoped (`set -t`); the copy-mode key bindings are server-global
  // (tmux key tables aren't per-session) but idempotent — re-binding the same
  // key on every create is harmless.
  exec(["set", "-t", sessionName, "set-clipboard", "on"]);
  exec([
    "bind-key",
    "-T",
    "copy-mode",
    "MouseDragEnd1Pane",
    "send-keys",
    "-X",
    "copy-pipe-and-cancel",
  ]);
  exec([
    "bind-key",
    "-T",
    "copy-mode-vi",
    "MouseDragEnd1Pane",
    "send-keys",
    "-X",
    "copy-pipe-and-cancel",
  ]);

  // Scroll-mode (copy-mode) banner.
  //
  // When mouse mode is on, scrolling up puts the pane in tmux copy-mode, where
  // keystrokes drive selection/navigation instead of reaching the shell —
  // users perceive this as "the terminal is frozen / I can't type". ttyd
  // renders whatever tmux draws, so we surface a prominent banner on the
  // pane's top border whenever copy-mode is active, and hide it otherwise.
  // Both the format and the pane-mode-changed hook are scoped to this session
  // (`set -t` / `set-hook -t`) so neither leaks into unrelated tmux sessions
  // on the same server.
  exec([
    "set",
    "-t",
    sessionName,
    "pane-border-format",
    " #[align=centre]#[bg=colour208,fg=black,bold] ⬆ SCROLL MODE — press Esc or q to resume typing ⬆ #[default]",
  ]);
  exec([
    "set-hook",
    "-t",
    sessionName,
    "pane-mode-changed",
    'if -F "#{pane_in_mode}" "set-option -w pane-border-status top" "set-option -w pane-border-status off"',
  ]);
}

/**
 * Get the current ISO timestamp.
 */
function nowISO(): string {
  return new Date().toISOString();
}

// ---------------------------------------------------------------------------
// TmuxSessionProvider
// ---------------------------------------------------------------------------

interface PersistedTerminal {
  pid: number;
  port: number;
}

class TmuxSessionProvider implements SessionProvider {
  readonly name = PROVIDER_NAME;

  /** Logger — bound to plugin source; no-op until init() supplies host logger. */
  private log: BoundLogger = new BoundLogger(undefined, PLUGIN_NAME);

  /** TypedStore handles — assigned in init() once host storage is available. */
  private sessionsStore: TypedStore<SessionInfo[]> | null = null;
  private terminalsStore: TypedStore<Record<string, PersistedTerminal>> | null =
    null;

  /** In-memory map of ttyd PIDs keyed by session ID. */
  private ttydPids: Map<string, number> = new Map();

  /** In-memory map of ttyd port assignments keyed by session ID. */
  private ttydPorts: Map<string, number> = new Map();

  // -----------------------------------------------------------------------
  // Lifecycle
  // -----------------------------------------------------------------------

  /**
   * Initialise the provider with host services. Called from onServerStart.
   */
  async init(services: HostServices): Promise<void> {
    this.log = new BoundLogger(services.logger, PLUGIN_NAME);

    if (services.storage) {
      this.sessionsStore = new TypedStore<SessionInfo[]>(
        services.storage,
        STORAGE_NAMESPACE,
        STORAGE_KEY_SESSIONS,
        services.logger,
        PLUGIN_NAME,
      );
      this.terminalsStore = new TypedStore<Record<string, PersistedTerminal>>(
        services.storage,
        STORAGE_NAMESPACE,
        STORAGE_KEY_TERMINALS,
        services.logger,
        PLUGIN_NAME,
      );
    }

    this.log.info("TmuxSessionProvider initialising", { provider: this.name });

    // Verify tmux is available
    try {
      const version = tmuxExec(["-V"]);
      this.log.info("tmux detected", { version });
    } catch {
      this.log.error(
        "tmux is not installed or not in PATH — session provider will not function",
      );
    }

    // Reconcile persisted sessions against actual tmux state
    await this.reconcileSessions();

    this.log.info("TmuxSessionProvider ready");
  }

  /**
   * Graceful shutdown: stop all ttyd terminals.
   */
  async shutdown(context?: { reason: "reload" | "shutdown" }): Promise<void> {
    if (context?.reason === "reload") {
      this.log.info("Hot-reload: preserving tmux sessions and ttyd processes");
      await this.persistTerminals();
      this.ttydPids.clear();
      this.ttydPorts.clear();
      return;
    }

    this.log.info("TmuxSessionProvider shutting down — stopping terminals");
    const stopPromises: Promise<void>[] = [];
    for (const [sessionId] of this.ttydPids) {
      stopPromises.push(this.stopTerminal(sessionId));
    }
    await Promise.allSettled(stopPromises);
    try {
      await this.terminalsStore?.delete();
    } catch {
      /* ignore */
    }
    this.log.info("TmuxSessionProvider shutdown complete");
  }

  /**
   * Full teardown for `vibe nuke`. Reaps every terminal-server (ttyd)
   * process this plugin spawned — both the in-memory tracked ones and any
   * surviving ttyd still attached to a vibe-* tmux session — then wipes the
   * plugin's persisted storage namespace (sessions + terminals).
   *
   * Deliberately conservative about tmux: a nuke does NOT kill the user's
   * tmux server or user-created tmux sessions. We only reap the
   * agent-spawned ttyd terminal servers and clear our own storage; orphaned
   * tmux sessions (if any) are left for the user to reap explicitly.
   *
   * @returns the number of ttyd processes reaped.
   */
  async nuke(): Promise<{ terminalsReaped: number }> {
    this.log.info("TmuxSessionProvider nuke — reaping spawned terminals");

    // 1. Reap the ttyd processes we are currently tracking in memory. Reuse
    //    the existing per-terminal teardown so PID/port maps + the terminals
    //    store stay consistent.
    const tracked = [...this.ttydPids.keys()];
    let terminalsReaped = 0;
    await Promise.allSettled(
      tracked.map(async (sessionId) => {
        const pid = this.ttydPids.get(sessionId);
        await this.stopTerminal(sessionId);
        if (pid !== undefined) terminalsReaped++;
      }),
    );

    // 2. Belt-and-braces: reap any ttyd still attached to one of OUR vibe-*
    //    tmux sessions that we did not have tracked in memory (e.g. spawned
    //    before a daemon restart). We scope strictly to ttyd whose command
    //    line is `tmux attach -t vibe-*` so we never touch a ttyd the user
    //    started for an unrelated terminal.
    try {
      const pgrepResult = Bun.spawnSync(["pgrep", "-a", "ttyd"], {
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      });
      const raw = pgrepResult.stdout.toString().trim();
      if (raw) {
        const stillTracked = new Set(this.ttydPids.values());
        for (const line of raw.split("\n")) {
          const parts = line.trim().split(/\s+/);
          const pid = parseInt(parts[0] ?? "0", 10);
          if (!pid || stillTracked.has(pid)) continue;
          const tIdx = parts.indexOf("-t");
          const tmuxTarget = tIdx !== -1 ? parts[tIdx + 1] : null;
          if (!tmuxTarget || !tmuxTarget.startsWith("vibe-")) continue;
          if (!isProcessAlive(pid)) continue;
          this.log.info("Reaping untracked ttyd attached to vibe session", {
            pid,
            tmuxTarget,
          });
          await gracefulKill(pid);
          terminalsReaped++;
        }
      }
    } catch {
      // pgrep absent or no ttyd processes — nothing to sweep.
    }

    this.ttydPids.clear();
    this.ttydPorts.clear();

    // 3. Wipe the plugin's persisted storage namespace (both keys).
    try {
      await this.terminalsStore?.delete();
    } catch {
      /* ignore */
    }
    try {
      await this.sessionsStore?.delete();
    } catch {
      /* ignore */
    }

    this.log.info("TmuxSessionProvider nuke complete", { terminalsReaped });
    return { terminalsReaped };
  }

  // -----------------------------------------------------------------------
  // SessionProvider — create / terminate / getInfo / list
  // -----------------------------------------------------------------------

  async create(config: SessionConfig): Promise<SessionInfo> {
    const sanitizedEnv = sanitizeSessionEnvironment(config.environment);

    // Attach-or-create: if caller supplied a provider-native name and a
    // matching tmux session already exists on the host, hand off to
    // adopt() so the agent and any external tmux user share the same
    // session. If no match, create with that exact name.
    if (config.externalName) {
      const target = config.externalName;
      if (
        target.length === 0 ||
        target.length > 128 ||
        /[\0\r\n:.\s]/.test(target)
      ) {
        throw new Error(`Invalid externalName: ${target}`);
      }
      if (tmuxExecSilent(["has-session", "-t", target])) {
        this.log.info("create(): attaching to existing tmux session", {
          target,
        });
        if (sanitizedEnv) {
          applyTmuxSessionEnvironment(target, sanitizedEnv, tmuxExecSilent);
        }
        return this.adopt(target, config.name);
      }
      // No matching session — create with the exact requested name.
      const now = nowISO();
      const args: string[] = ["new-session", "-d", "-s", target];
      if (config.workingDirectory) args.push("-c", config.workingDirectory);
      if (config.size)
        args.push(
          "-x",
          String(config.size.cols),
          "-y",
          String(config.size.rows),
        );
      const envBundle = sanitizedEnv
        ? writeSelfUnlinkingEnvFile(sanitizedEnv)
        : null;
      if (envBundle) {
        args.push(...buildTmuxEnvWrapperArgs(envBundle.filePath, config.shell));
      } else if (config.shell) {
        args.push(config.shell);
      }
      try {
        tmuxExec(args);
        envBundle?.scheduleFallbackCleanup();
      } catch (err) {
        envBundle?.cleanup();
        throw err;
      }
      if (sanitizedEnv) {
        applyTmuxSessionEnvironment(target, sanitizedEnv, tmuxExecSilent);
      }
      applyTmuxSessionDefaults(target);
      if (config.command)
        tmuxExecSilent(["send-keys", "-t", target, config.command, "Enter"]);
      const id = target.startsWith("vibe-")
        ? target.slice(5) || target
        : target;
      const pid = this.getSessionPanePid(target);
      const info: SessionInfo = {
        id,
        name: config.name,
        status: "active",
        provider: this.name,
        command: config.command,
        workingDirectory: config.workingDirectory,
        pid: pid ?? undefined,
        projectId: config.projectId,
        createdAt: now,
        updatedAt: now,
        metadata: {
          tmuxSessionName: target,
          shell: config.shell,
          size: config.size,
          createdWithExplicitName: true,
        },
      };
      await this.saveSession(info);
      this.log.info("Tmux session created with explicit name", {
        id,
        target,
      });
      return info;
    }

    const id = config.id || generateId();
    const sessionName = `vibe-${id.substring(0, 8)}`;
    const now = nowISO();

    this.log.info("Creating tmux session", {
      id,
      name: config.name,
      sessionName,
    });

    // Resume-safe: if a tmux session with this name is already alive — the
    // agent restarted but tmux kept running, or the svc marked the session
    // "stopped" after a transient tunnel drop — reuse it instead of calling
    // `new-session`, which fails with "duplicate session" and leaves the
    // session unrecoverable ("No terminal URL available" in the UI). We keep
    // the caller's full `id` so the record continues to match the backend.
    const alreadyRunning = tmuxExecSilent(["has-session", "-t", sessionName]);

    if (alreadyRunning) {
      this.log.info("Reusing existing tmux session on resume", {
        id,
        sessionName,
      });
    } else {
      // Build tmux new-session command
      const args: string[] = ["new-session", "-d", "-s", sessionName];

      if (config.workingDirectory) {
        args.push("-c", config.workingDirectory);
      }

      if (config.size) {
        args.push(
          "-x",
          String(config.size.cols),
          "-y",
          String(config.size.rows),
        );
      }

      // Inject initial-shell environment via self-unlinking 0600 file so
      // values never appear on argv, in scrollback, or in shell history, and
      // reach pane 0 immediately even on an already-running tmux server.
      const envBundle = sanitizedEnv
        ? writeSelfUnlinkingEnvFile(sanitizedEnv)
        : null;
      if (envBundle) {
        args.push(...buildTmuxEnvWrapperArgs(envBundle.filePath, config.shell));
      } else if (config.shell) {
        // If a shell is specified, use it as the window command
        args.push(config.shell);
      }

      try {
        tmuxExec(args);
        envBundle?.scheduleFallbackCleanup();
      } catch (err) {
        envBundle?.cleanup();
        this.log.error("Failed to create tmux session", {
          id,
          error: String(err),
        });
        throw new Error(`Failed to create tmux session: ${err}`, {
          cause: err,
        });
      }
    }

    // Apply session-level environment variables for future windows/panes via
    // `tmux source-file` (0600 temp file, unlinked immediately; zero argv leak).
    if (sanitizedEnv) {
      applyTmuxSessionEnvironment(sessionName, sanitizedEnv, tmuxExecSilent);
    }

    // Terminal interaction defaults (mouse off → native browser selection,
    // plus the copy-mode ergonomics that apply once mouse mode is toggled on).
    applyTmuxSessionDefaults(sessionName);

    // If an initial command is given, send it — but only for a freshly
    // created session. Never re-inject the command into a tmux we adopted on
    // resume; the original process is already running there.
    if (config.command && !alreadyRunning) {
      tmuxExecSilent(["send-keys", "-t", sessionName, config.command, "Enter"]);
    }

    // Get the PID of the session's first pane
    const pid = this.getSessionPanePid(sessionName);

    const info: SessionInfo = {
      id,
      name: config.name,
      status: "active",
      provider: this.name,
      command: config.command,
      workingDirectory: config.workingDirectory,
      pid: pid ?? undefined,
      projectId: config.projectId,
      createdAt: now,
      updatedAt: now,
      metadata: {
        tmuxSessionName: sessionName,
        shell: config.shell,
        size: config.size,
      },
    };

    await this.saveSession(info);

    this.log.info("Tmux session created", { id, sessionName, pid });
    return info;
  }

  async terminate(sessionId: string): Promise<void> {
    const session = await this.getInfo(sessionId);
    if (!session) {
      this.log.warn("Terminate called for unknown session", { sessionId });
      return;
    }

    const tmuxName = this.getTmuxName(session);
    this.log.info("Terminating tmux session", {
      sessionId,
      tmuxName,
    });

    // Stop terminal first if running
    if (this.ttydPids.has(sessionId)) {
      await this.stopTerminal(sessionId);
    }

    // Kill the tmux session
    tmuxExecSilent(["kill-session", "-t", tmuxName]);

    // Update stored state
    session.status = "terminated";
    session.updatedAt = nowISO();
    session.terminal = undefined;
    await this.saveSession(session);

    this.log.info("Tmux session terminated", { sessionId });
  }

  async getInfo(sessionId: string): Promise<SessionInfo | null> {
    const sessions = await this.loadSessions();
    const session = sessions.find((s) => s.id === sessionId) ?? null;

    if (session) {
      // Refresh live status from tmux
      const tmuxName = this.getTmuxName(session);
      const exists = tmuxExecSilent(["has-session", "-t", tmuxName]);
      if (!exists && session.status === "active") {
        session.status = "inactive";
        session.updatedAt = nowISO();
        await this.saveSession(session);
      } else if (exists && session.status === "inactive") {
        session.status = "active";
        session.updatedAt = nowISO();
        await this.saveSession(session);
      }

      // Attach terminal info if running
      const termInfo = this.getRunningTerminalInfo(sessionId);
      if (termInfo) {
        session.terminal = termInfo;
      }
    }

    return session;
  }

  async list(): Promise<SessionInfo[]> {
    const sessions = await this.loadSessions();
    // Refresh statuses
    for (const session of sessions) {
      if (session.status === "terminated") continue;
      const tmuxName = this.getTmuxName(session);
      const exists = tmuxExecSilent(["has-session", "-t", tmuxName]);
      if (!exists && session.status === "active") {
        session.status = "inactive";
        session.updatedAt = nowISO();
      } else if (exists && session.status !== "active") {
        session.status = "active";
        session.updatedAt = nowISO();
      }
      // Attach terminal info
      const termInfo = this.getRunningTerminalInfo(session.id);
      if (termInfo) {
        session.terminal = termInfo;
      }
    }
    await this.saveSessions(sessions);
    return sessions;
  }

  // -----------------------------------------------------------------------
  // SessionProvider — command / keys / interrupt / capture
  // -----------------------------------------------------------------------

  async sendCommand(sessionId: string, command: string): Promise<void> {
    const session = await this.requireSession(sessionId);
    const tmuxName = this.getTmuxName(session);

    this.log.debug("Sending command", { sessionId, length: command.length });
    try {
      tmuxExec(["send-keys", "-t", tmuxName, command, "Enter"]);
    } catch (err) {
      this.log.error("Failed to send command", {
        sessionId,
        error: String(err),
      });
      throw new Error(
        `Failed to send command to session ${sessionId}: ${err}`,
        { cause: err },
      );
    }
  }

  async sendKeys(sessionId: string, keys: string): Promise<void> {
    const session = await this.requireSession(sessionId);
    const tmuxName = this.getTmuxName(session);

    this.log.debug("Sending keys", { sessionId, length: keys.length });
    try {
      tmuxExec(["send-keys", "-t", tmuxName, keys]);
    } catch (err) {
      this.log.error("Failed to send keys", {
        sessionId,
        error: String(err),
      });
      throw new Error(`Failed to send keys to session ${sessionId}: ${err}`, {
        cause: err,
      });
    }
  }

  async sendInterrupt(sessionId: string): Promise<void> {
    const session = await this.requireSession(sessionId);
    const tmuxName = this.getTmuxName(session);

    this.log.debug("Sending interrupt (C-c)", { sessionId });
    try {
      tmuxExec(["send-keys", "-t", tmuxName, "C-c"]);
    } catch (err) {
      this.log.error("Failed to send interrupt", {
        sessionId,
        error: String(err),
      });
      throw new Error(
        `Failed to send interrupt to session ${sessionId}: ${err}`,
        { cause: err },
      );
    }
  }

  async captureOutput(sessionId: string): Promise<string> {
    const session = await this.requireSession(sessionId);
    const tmuxName = this.getTmuxName(session);

    this.log.debug("Capturing output", { sessionId });
    try {
      const output = tmuxExec(["capture-pane", "-t", tmuxName, "-p"]);
      return output;
    } catch (err) {
      this.log.error("Failed to capture output", {
        sessionId,
        error: String(err),
      });
      throw new Error(
        `Failed to capture output from session ${sessionId}: ${err}`,
        { cause: err },
      );
    }
  }

  // -----------------------------------------------------------------------
  // SessionProvider — rename / toggleMouse / getTerminationStatus
  // -----------------------------------------------------------------------

  async rename(sessionId: string, newName: string): Promise<void> {
    const session = await this.requireSession(sessionId);
    const tmuxName = this.getTmuxName(session);

    this.log.info("Renaming session", {
      sessionId,
      from: session.name,
      to: newName,
    });

    try {
      // Rename the display name in our records (not the tmux session name,
      // which is vibe-{id} and must stay stable for lookups)
      session.name = newName;
      session.updatedAt = nowISO();
      await this.saveSession(session);
    } catch (err) {
      this.log.error("Failed to rename session", {
        sessionId,
        error: String(err),
      });
      throw new Error(`Failed to rename session ${sessionId}: ${err}`, {
        cause: err,
      });
    }

    // Also rename the tmux session for cosmetic purposes
    const newTmuxName = `vibe-${session.id}`;
    tmuxExecSilent(["rename-session", "-t", tmuxName, newTmuxName]);
  }

  async toggleMouse(sessionId: string): Promise<boolean> {
    const session = await this.requireSession(sessionId);
    const tmuxName = this.getTmuxName(session);

    // Read current mouse setting
    let mouseOn: boolean;
    try {
      const value = tmuxExec(["show-options", "-t", tmuxName, "-v", "mouse"]);
      mouseOn = value.trim() === "on";
    } catch {
      // Default to off if we can't read
      mouseOn = false;
    }

    const newState = mouseOn ? "off" : "on";
    tmuxExecSilent(["set", "-t", tmuxName, "mouse", newState]);

    this.log.debug("Toggled mouse", { sessionId, mouse: newState });
    return newState === "on";
  }

  async getTerminationStatus(
    sessionId: string,
  ): Promise<{ terminated: boolean; exists: boolean }> {
    const sessions = await this.loadSessions();
    const session = sessions.find((s) => s.id === sessionId);

    if (!session) {
      return { terminated: true, exists: false };
    }

    const tmuxName = this.getTmuxName(session);
    const exists = tmuxExecSilent(["has-session", "-t", tmuxName]);

    return {
      terminated: session.status === "terminated" || !exists,
      exists,
    };
  }

  // -----------------------------------------------------------------------
  // SessionProvider — terminal (ttyd) management
  // -----------------------------------------------------------------------

  async getTerminalInfo(sessionId: string): Promise<TerminalInfo | null> {
    return this.getRunningTerminalInfo(sessionId);
  }

  async startTerminal(sessionId: string, port?: number): Promise<TerminalInfo> {
    const session = await this.requireSession(sessionId);
    const tmuxName = this.getTmuxName(session);

    // If already running, return existing info
    const existing = this.getRunningTerminalInfo(sessionId);
    if (existing) {
      this.log.debug("Terminal already running", { sessionId, ...existing });
      return existing;
    }

    // Find an available port via the SDK helper, but start the scan ABOVE the
    // highest port we've already handed out. `findAvailablePort` only OS-probes
    // free ports — during the window between assigning a port and ttyd actually
    // binding it (the sleep below), a concurrent/back-to-back start would
    // otherwise re-pick the same not-yet-bound port and one ttyd would die on
    // bind. Excluding in-flight ports makes per-session ports collision-free.
    const inUsePorts = [...this.ttydPorts.values()];
    const scanStart = inUsePorts.length
      ? Math.max(TTYD_BASE_PORT, Math.max(...inUsePorts) + 1)
      : TTYD_BASE_PORT;
    const assignedPort =
      port ?? (await findAvailablePort(scanStart, TTYD_PORT_RANGE));

    this.log.info("Starting ttyd terminal", {
      sessionId,
      tmuxName,
      port: assignedPort,
    });

    // Build the ttyd shell environment.
    // Set tmux-identifying vars, and strip other providers' vars if the
    // agent happens to run inside wezterm/screen/zellij.
    const ttydEnv: Record<string, string | undefined> = { ...process.env };
    ttydEnv.VIBECONTROLS_PROVIDER = "tmux";

    const otherProviderVars: Record<string, string[]> = {
      wezterm: ["WEZTERM_PANE", "WEZTERM_UNIX_SOCKET"],
      screen: ["STY", "WINDOW"],
      zellij: ["ZELLIJ", "ZELLIJ_SESSION_NAME", "ZELLIJ_PANE_ID"],
    };
    for (const vars of Object.values(otherProviderVars)) {
      for (const v of vars) {
        if (v in ttydEnv) delete ttydEnv[v];
      }
    }

    // Resolve (and auto-download if missing) the ttyd binary BEFORE spawning.
    // Falling back to a bare "ttyd" name here let Bun throw an opaque ENOENT
    // ("Executable not found in $PATH") only after the session had already been
    // created on the agent, which the backend surfaced to the UI as a generic
    // INTERNAL_SERVER_ERROR. Installing up front makes ttyd self-provisioning.
    const ttydCmd = await ensureTtydBinary(this.log);

    const child = Bun.spawn(
      buildTtydArgs(ttydCmd, assignedPort, ["tmux", "attach", "-t", tmuxName]),
      {
        stdout: "ignore",
        // Pipe stderr so a ttyd that exits on launch (port already bound,
        // missing tmux target, bad binary) is DIAGNOSABLE. Previously this was
        // "ignore" + no liveness check, so a dead-on-arrival ttyd was stored
        // with a soon-dead PID and only surfaced downstream as the opaque
        // "Terminal not running for this session" (commonly on the 2nd+
        // session). We drain it continuously (capped) so the pipe never blocks
        // a long-lived ttyd, and read the captured text only if ttyd died.
        stderr: "pipe",
        stdin: "ignore",
        env: ttydEnv as Record<string, string>,
      },
    );

    if (!child.pid) {
      throw new Error("Failed to start ttyd — no PID returned");
    }

    let ttydStderr = "";
    const stderrStream = child.stderr as ReadableStream<Uint8Array> | undefined;
    if (stderrStream && typeof stderrStream.getReader === "function") {
      void (async () => {
        try {
          const reader = stderrStream.getReader();
          const dec = new TextDecoder();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (ttydStderr.length < 4096)
              ttydStderr += dec.decode(value, { stream: true });
          }
        } catch {
          // stream closed/cancelled — nothing to capture
        }
      })();
    }

    // Give ttyd a moment to bind the port, then confirm it actually survived.
    await sleep(500);
    if (child.exitCode !== null || !isProcessAlive(child.pid)) {
      const detail = ttydStderr.trim().slice(0, 300) || "no stderr captured";
      this.log.error("ttyd exited immediately after launch", {
        sessionId,
        tmuxName,
        port: assignedPort,
        exitCode: child.exitCode,
        stderr: detail,
      });
      throw new Error(
        `ttyd exited immediately (code ${child.exitCode ?? "unknown"}) on port ${assignedPort} ` +
          `attaching tmux session "${tmuxName}": ${detail}`,
      );
    }

    // Store references
    this.ttydPids.set(sessionId, child.pid);
    this.ttydPorts.set(sessionId, assignedPort);
    await this.persistTerminals();

    const terminalInfo: TerminalInfo = {
      url: `http://localhost:${assignedPort}`,
      port: assignedPort,
      pid: child.pid,
      host: TTYD_HOST,
      wsPath: TTYD_WS_PATH,
      subprotocols: [...TTYD_SUBPROTOCOLS],
    };

    // Update session record with terminal info
    session.terminal = terminalInfo;
    session.updatedAt = nowISO();
    await this.saveSession(session);

    this.log.info("ttyd terminal started", {
      sessionId,
      port: assignedPort,
      pid: child.pid,
    });

    return terminalInfo;
  }

  async stopTerminal(sessionId: string): Promise<void> {
    const pid = this.ttydPids.get(sessionId);
    if (!pid) {
      this.log.debug("No ttyd process found for session", { sessionId });
      return;
    }

    this.log.info("Stopping ttyd terminal", {
      sessionId,
      pid,
    });

    await gracefulKill(pid);

    this.ttydPids.delete(sessionId);
    this.ttydPorts.delete(sessionId);
    await this.persistTerminals();

    // Clear terminal from session record
    const session = await this.getInfo(sessionId);
    if (session) {
      session.terminal = undefined;
      session.updatedAt = nowISO();
      await this.saveSession(session);
    }

    this.log.info("ttyd terminal stopped", { sessionId });
  }

  // -----------------------------------------------------------------------
  // SessionProvider — system-level listing and bulk operations
  // -----------------------------------------------------------------------

  async listSystemSessions(): Promise<SystemSessionInfo[]> {
    try {
      const raw = tmuxExec([
        "list-sessions",
        "-F",
        "#{session_id}:#{session_name}:#{session_windows}:#{session_attached}:#{session_created}",
      ]);

      if (!raw) return [];

      return raw.split("\n").map((line) => {
        const [id, name, windows, attached, created] = line.split(":");
        return {
          id: id ?? "",
          name: name ?? "",
          windows: parseInt(windows ?? "0", 10),
          attached: attached === "1",
          createdAt: created
            ? new Date(parseInt(created, 10) * 1000).toISOString()
            : undefined,
        };
      });
    } catch {
      // tmux list-sessions fails when there are no sessions
      return [];
    }
  }

  async listSystemTerminals(): Promise<SystemTerminalInfo[]> {
    const terminals: SystemTerminalInfo[] = [];

    for (const [sessionId, pid] of this.ttydPids) {
      const port = this.ttydPorts.get(sessionId);
      if (pid && port !== undefined) {
        terminals.push({
          pid,
          port,
          sessionId,
        });
      }
    }

    // Also look for any orphaned ttyd processes via pgrep
    try {
      const pgrepResult = Bun.spawnSync(["pgrep", "-a", "ttyd"], {
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      });
      const raw = pgrepResult.stdout.toString().trim();

      if (raw) {
        for (const line of raw.split("\n")) {
          const parts = line.trim().split(/\s+/);
          const pid = parseInt(parts[0] ?? "0", 10);
          if (!pid) continue;

          // Skip already-tracked processes
          if ([...this.ttydPids.values()].includes(pid)) continue;

          // Try to extract port from command line
          const portIdx = parts.indexOf("--port");
          const port =
            portIdx !== -1 ? parseInt(parts[portIdx + 1] ?? "0", 10) : 0;

          terminals.push({ pid, port: port || 0 });
        }
      }
    } catch {
      // pgrep returns non-zero when no processes found — that's fine
    }

    return terminals;
  }

  async bulkKillSystemSessions(
    sessionIds: string[],
  ): Promise<{ killed: number; failed: number }> {
    let killed = 0;
    let failed = 0;

    for (const sid of sessionIds) {
      const success = tmuxExecSilent(["kill-session", "-t", sid]);
      if (success) {
        killed++;
      } else {
        failed++;
      }
    }

    this.log.info("Bulk kill system sessions", { killed, failed });
    return { killed, failed };
  }

  async bulkKillSystemTerminals(
    pids: number[],
  ): Promise<{ killed: number; failed: number }> {
    let killed = 0;
    let failed = 0;

    const killPromises = pids.map(async (pid) => {
      try {
        await gracefulKill(pid);
        killed++;

        // Remove from tracked processes if present
        for (const [sessionId, trackedPid] of this.ttydPids) {
          if (trackedPid === pid) {
            this.ttydPids.delete(sessionId);
            this.ttydPorts.delete(sessionId);
            break;
          }
        }
      } catch {
        failed++;
      }
    });

    await Promise.allSettled(killPromises);

    this.log.info("Bulk kill system terminals", { killed, failed });
    return { killed, failed };
  }

  // -----------------------------------------------------------------------
  // SessionProvider — health / project filter / cleanup
  // -----------------------------------------------------------------------

  async healthCheck(): Promise<HealthCheckResult> {
    let tmuxOk: boolean;
    let tmuxVersion: string;
    let sessionCount = 0;
    const terminalCount = this.ttydPids.size;

    try {
      tmuxVersion = tmuxExec(["-V"]);
      tmuxOk = true;
    } catch {
      return {
        ok: false,
        sessions: 0,
        terminals: terminalCount,
        message: "tmux is not available",
      };
    }

    try {
      const sysSessions = await this.listSystemSessions();
      sessionCount = sysSessions.length;
    } catch {
      // Ignore — zero sessions
    }

    // Check ttyd availability
    // (tmux/ttyd themselves are POSIX-only — Windows users should run
    // this plugin under WSL2 — but the discovery probe stays portable.)
    let ttydOk = false;
    try {
      // Prefer the provider-managed cache (absolute path, immune to the
      // Bun.which PATH snapshot) then fall back to a PATH lookup.
      ttydOk =
        resolveBinary("ttyd") !== null ||
        Bun.which("ttyd", { PATH: process.env.PATH }) !== null;
    } catch {
      // ttyd not found
    }

    const messages: string[] = [tmuxVersion];
    if (!ttydOk) {
      messages.push("ttyd not found — web terminals unavailable");
    }

    return {
      ok: tmuxOk,
      sessions: sessionCount,
      terminals: terminalCount,
      message: messages.join("; "),
    };
  }

  async getSessionsByProject(projectId: string): Promise<SessionInfo[]> {
    const sessions = await this.list();
    return sessions.filter((s) => s.projectId === projectId);
  }

  async cleanup(): Promise<{ cleaned: number }> {
    this.log.info("Running cleanup");

    const sessions = await this.loadSessions();
    let cleaned = 0;
    const kept: SessionInfo[] = [];

    for (const session of sessions) {
      const tmuxName = this.getTmuxName(session);
      const exists = tmuxExecSilent(["has-session", "-t", tmuxName]);

      if (session.status === "terminated" || !exists) {
        // Stop terminal if somehow still running
        if (this.ttydPids.has(session.id)) {
          await this.stopTerminal(session.id);
        }

        // Kill the tmux session if it still exists but was marked terminated
        if (exists && session.status === "terminated") {
          tmuxExecSilent(["kill-session", "-t", tmuxName]);
        }

        cleaned++;
        this.log.debug("Cleaned session", {
          id: session.id,
          name: session.name,
        });
      } else {
        kept.push(session);
      }
    }

    await this.saveSessions(kept);

    this.log.info("Cleanup complete", { cleaned, remaining: kept.length });
    return { cleaned };
  }

  // -----------------------------------------------------------------------
  // Core agent interface aliases
  // -----------------------------------------------------------------------

  async get(sessionId: string): Promise<SessionInfo | null> {
    return this.getInfo(sessionId);
  }

  async kill(sessionId: string): Promise<void> {
    return this.terminate(sessionId);
  }

  async interrupt(sessionId: string): Promise<void> {
    return this.sendInterrupt(sessionId);
  }

  async capture(sessionId: string): Promise<string> {
    return this.captureOutput(sessionId);
  }

  async resize(sessionId: string, cols: number, rows: number): Promise<void> {
    const session = await this.requireSession(sessionId);
    const tmuxName = this.getTmuxName(session);
    tmuxExecSilent([
      "resize-window",
      "-t",
      tmuxName,
      "-x",
      String(cols),
      "-y",
      String(rows),
    ]);
  }

  async listSystem(): Promise<SystemSessionInfo[]> {
    return this.listSystemSessions();
  }

  async killSystem(sessionId: string): Promise<void> {
    tmuxExecSilent(["kill-session", "-t", sessionId]);
  }

  async killSystemTerminal(pid: number): Promise<void> {
    await gracefulKill(pid);
    // Remove from tracked processes if present
    for (const [sessionId, trackedPid] of this.ttydPids) {
      if (trackedPid === pid) {
        this.ttydPids.delete(sessionId);
        this.ttydPorts.delete(sessionId);
        break;
      }
    }
  }

  // -----------------------------------------------------------------------
  // Orphan discovery & adoption
  // -----------------------------------------------------------------------

  async discoverOrphans(): Promise<OrphanSessionInfo[]> {
    const known = new Set(
      (await this.loadSessions())
        .filter((s) => s.status !== "terminated")
        .map((s) => this.getTmuxName(s)),
    );
    const sys = await this.listSystemSessions();
    return sys
      .filter((s) => s.name.startsWith("vibe-") && !known.has(s.name))
      .map((s) => ({
        externalName: s.name,
        provider: "tmux",
        windows: s.windows,
        attached: s.attached,
        createdAt: s.createdAt,
      }));
  }

  async adopt(
    externalName: string,
    displayName?: string,
  ): Promise<SessionInfo> {
    const tmuxName = externalName;
    if (!tmuxName.startsWith("vibe-")) {
      throw new Error(
        `Refusing to adopt tmux session "${tmuxName}" — only vibe-* sessions are adoptable`,
      );
    }
    if (!tmuxExecSilent(["has-session", "-t", tmuxName])) {
      throw new Error(`Tmux session "${tmuxName}" does not exist`);
    }

    const id = tmuxName.slice("vibe-".length) || tmuxName;

    // Idempotent: if already tracked, no-op + ensure ttyd is up.
    const existing = (await this.loadSessions()).find((s) => s.id === id);
    if (existing) {
      this.log.info("Adopt: session already tracked", { id, tmuxName });
      if (!this.ttydPids.has(id)) {
        try {
          await this.startTerminal(id);
        } catch (err) {
          this.log.warn("Adopt: failed to start ttyd for tracked session", {
            id,
            error: String(err),
          });
        }
      }
      return (await this.getInfo(id)) ?? existing;
    }

    // Normalise interaction defaults on adopt too: a session created by an
    // older agent build may still carry `mouse on`, which would re-introduce
    // the copy-mode "scroll mode" trap. configureTmuxSession is idempotent.
    applyTmuxSessionDefaults(tmuxName);

    const now = nowISO();
    const pid = this.getSessionPanePid(tmuxName);
    const info: SessionInfo = {
      id,
      name: displayName || tmuxName,
      status: "active",
      provider: this.name,
      pid: pid ?? undefined,
      createdAt: now,
      updatedAt: now,
      metadata: {
        tmuxSessionName: tmuxName,
        adopted: true,
      },
    };
    await this.saveSession(info);
    this.log.info("Adopted orphan tmux session", { id, tmuxName });

    // Best-effort ttyd spawn so the user can immediately attach.
    try {
      const term = await this.startTerminal(id);
      info.terminal = term;
      await this.saveSession(info);
    } catch (err) {
      this.log.warn("Adopt: ttyd start failed (session still adopted)", {
        id,
        error: String(err),
      });
    }
    return info;
  }

  // -----------------------------------------------------------------------
  // Capability & extended capture methods
  // -----------------------------------------------------------------------

  getCapabilities(): SessionProviderCapabilities {
    return {
      provider: "tmux",
      features: {
        mouse: true,
        resize: true,
        capture: true,
        webTerminal: true,
        splitPanes: true,
        tabs: false,
        scrollback: true,
        clipboard: true,
        search: true,
      },
      platform: ["linux", "macos"],
    };
  }

  async getScrollback(sessionId: string, lines: number): Promise<string> {
    const session = await this.requireSession(sessionId);
    const tmuxName = this.getTmuxName(session);

    this.log.debug("Getting scrollback", { sessionId, lines });
    try {
      const output = tmuxExec([
        "capture-pane",
        "-t",
        tmuxName,
        "-p",
        "-S",
        `-${lines}`,
      ]);
      return output;
    } catch (err) {
      this.log.error("Failed to get scrollback", {
        sessionId,
        error: String(err),
      });
      throw new Error(
        `Failed to get scrollback for session ${sessionId}: ${err}`,
        {
          cause: err,
        },
      );
    }
  }

  async searchOutput(
    sessionId: string,
    pattern: string,
  ): Promise<Array<{ line: number; content: string }>> {
    // Capture a large scrollback buffer and search through it
    const scrollback = await this.getScrollback(sessionId, 10000);
    const lines = scrollback.split("\n");
    const results: Array<{ line: number; content: string }> = [];

    let regex: RegExp;
    try {
      regex = new RegExp(pattern);
    } catch {
      // Fall back to literal string match if pattern is not valid regex
      regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }

    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i] ?? "")) {
        results.push({ line: i + 1, content: lines[i] ?? "" });
      }
    }

    this.log.debug("Search output completed", {
      sessionId,
      pattern,
      matches: results.length,
    });

    return results;
  }

  // -----------------------------------------------------------------------
  // Private helpers — storage (TypedStore-backed)
  // -----------------------------------------------------------------------

  private async loadSessions(): Promise<SessionInfo[]> {
    if (!this.sessionsStore) return [];
    const data = await this.sessionsStore.get();
    return data ?? [];
  }

  private async saveSessions(sessions: SessionInfo[]): Promise<void> {
    if (!this.sessionsStore) return;
    try {
      await this.sessionsStore.set(sessions);
    } catch (err) {
      this.log.error("Failed to save sessions to storage", {
        error: String(err),
      });
    }
  }

  private async saveSession(session: SessionInfo): Promise<void> {
    const sessions = await this.loadSessions();
    const idx = sessions.findIndex((s) => s.id === session.id);
    if (idx >= 0) {
      sessions[idx] = session;
    } else {
      sessions.push(session);
    }
    await this.saveSessions(sessions);
  }

  // -----------------------------------------------------------------------
  // Private helpers — tmux utilities
  // -----------------------------------------------------------------------

  private getTmuxName(session: SessionInfo): string {
    const meta = session.metadata as Record<string, unknown> | undefined;
    if (meta && typeof meta.tmuxSessionName === "string") {
      return meta.tmuxSessionName;
    }
    return `vibe-${session.id}`;
  }

  private getSessionPanePid(tmuxName: string): number | null {
    try {
      const raw = tmuxExec(["list-panes", "-t", tmuxName, "-F", "#{pane_pid}"]);
      const pid = parseInt(raw.split("\n")[0] ?? "", 10);
      return isNaN(pid) ? null : pid;
    } catch {
      return null;
    }
  }

  private async requireSession(sessionId: string): Promise<SessionInfo> {
    const session = await this.getInfo(sessionId);
    if (!session) {
      throw new Error(`Session not found: ${sessionId}`);
    }
    if (session.status === "terminated") {
      throw new Error(`Session is terminated: ${sessionId}`);
    }
    return session;
  }

  /**
   * Get TerminalInfo for a session if ttyd is currently running.
   */
  private getRunningTerminalInfo(sessionId: string): TerminalInfo | null {
    const pid = this.ttydPids.get(sessionId);
    const port = this.ttydPorts.get(sessionId);

    if (!pid || port === undefined) {
      return null;
    }

    // Verify process is still alive (SDK helper)
    if (!isProcessAlive(pid)) {
      this.ttydPids.delete(sessionId);
      this.ttydPorts.delete(sessionId);
      return null;
    }

    return {
      url: `http://localhost:${port}`,
      port,
      pid,
      host: TTYD_HOST,
      wsPath: TTYD_WS_PATH,
      subprotocols: [...TTYD_SUBPROTOCOLS],
    };
  }

  private async persistTerminals(): Promise<void> {
    if (!this.terminalsStore) return;
    const data: Record<string, PersistedTerminal> = {};
    for (const [sessionId, pid] of this.ttydPids) {
      const port = this.ttydPorts.get(sessionId);
      if (port !== undefined) {
        data[sessionId] = { pid, port };
      }
    }
    try {
      await this.terminalsStore.set(data);
    } catch {
      this.log.warn("Failed to persist terminal state");
    }
  }

  private async loadPersistedTerminals(): Promise<
    Record<string, PersistedTerminal>
  > {
    if (!this.terminalsStore) return {};
    const data = await this.terminalsStore.get();
    return data ?? {};
  }

  /**
   * Reconcile persisted session records against actual tmux state.
   * Recovers ttyd processes from persisted data and adopts orphans.
   */
  private async reconcileSessions(): Promise<void> {
    const sessions = await this.loadSessions();
    const persistedTerminals = await this.loadPersistedTerminals();
    let changed = false;

    for (const session of sessions) {
      if (session.status === "terminated") continue;

      const tmuxName = this.getTmuxName(session);
      const exists = tmuxExecSilent(["has-session", "-t", tmuxName]);

      if (!exists) {
        // Tmux session is gone
        if (session.status === "active") {
          session.status = "inactive";
          session.updatedAt = nowISO();
          session.terminal = undefined;
          changed = true;
          this.log.info("Reconciled: tmux session gone, marking inactive", {
            id: session.id,
          });
        }
        // Kill orphaned ttyd for dead tmux session
        const termData = persistedTerminals[session.id];
        if (termData && isProcessAlive(termData.pid)) {
          this.log.info("Killing orphaned ttyd for dead tmux session", {
            sessionId: session.id,
            pid: termData.pid,
          });
          await gracefulKill(termData.pid);
        }
        delete persistedTerminals[session.id];
        continue;
      }

      // Tmux session exists — try to recover ttyd
      const termData = persistedTerminals[session.id];
      if (termData) {
        if (isProcessAlive(termData.pid)) {
          // ttyd is still alive — re-adopt it
          this.ttydPids.set(session.id, termData.pid);
          this.ttydPorts.set(session.id, termData.port);
          session.terminal = {
            url: `http://localhost:${termData.port}`,
            port: termData.port,
            pid: termData.pid,
            host: TTYD_HOST,
            wsPath: TTYD_WS_PATH,
            subprotocols: [...TTYD_SUBPROTOCOLS],
          };
          session.status = "active";
          session.updatedAt = nowISO();
          changed = true;
          this.log.info("Recovered ttyd process", {
            sessionId: session.id,
            pid: termData.pid,
            port: termData.port,
          });
        } else {
          // ttyd died — clear stale data
          session.terminal = undefined;
          changed = true;
          delete persistedTerminals[session.id];
          this.log.info("Stale ttyd record cleared (process dead)", {
            sessionId: session.id,
          });
        }
      }

      // Ensure active tmux sessions are marked active
      if (exists && session.status !== "active") {
        session.status = "active";
        session.updatedAt = nowISO();
        changed = true;
      }
    }

    // Phase 2: Scan for orphaned ttyd processes not in persisted data
    try {
      const pgrepResult = Bun.spawnSync(["pgrep", "-a", "ttyd"], {
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      });
      const raw = pgrepResult.stdout.toString().trim();
      if (raw) {
        for (const line of raw.split("\n")) {
          const parts = line.trim().split(/\s+/);
          const pid = parseInt(parts[0] ?? "0", 10);
          if (!pid) continue;

          // Skip already-recovered processes
          if ([...this.ttydPids.values()].includes(pid)) continue;

          // Extract tmux session name from: tmux attach -t <name>
          const tIdx = parts.indexOf("-t");
          const tmuxTarget = tIdx !== -1 ? parts[tIdx + 1] : null;
          if (!tmuxTarget) continue;

          // Match to a known session
          const matchedSession = sessions.find(
            (s) =>
              s.status !== "terminated" && this.getTmuxName(s) === tmuxTarget,
          );
          if (!matchedSession) continue;

          // Extract port from --port <N>
          const portIdx = parts.indexOf("--port");
          const port =
            portIdx !== -1 ? parseInt(parts[portIdx + 1] ?? "0", 10) : 0;
          if (!port) continue;

          // Adopt the orphan
          this.ttydPids.set(matchedSession.id, pid);
          this.ttydPorts.set(matchedSession.id, port);
          matchedSession.terminal = {
            url: `http://localhost:${port}`,
            port,
            pid,
            host: TTYD_HOST,
            wsPath: TTYD_WS_PATH,
            subprotocols: [...TTYD_SUBPROTOCOLS],
          };
          matchedSession.status = "active";
          matchedSession.updatedAt = nowISO();
          changed = true;
          this.log.info("Adopted orphaned ttyd process", {
            sessionId: matchedSession.id,
            pid,
            port,
            tmuxTarget,
          });
        }
      }
    } catch {
      // pgrep not found or no ttyd processes — that's fine
    }

    if (changed) {
      await this.saveSessions(sessions);
    }
    await this.persistTerminals();
  }
}

// ---------------------------------------------------------------------------
// Plugin export
// ---------------------------------------------------------------------------

// Provider is a process-wide singleton — tmux+ttyd PIDs are global OS
// resources, so even if the factory ran multiple times we'd want to share
// the same provider instance to avoid double-spawning ttyd.
const provider = new TmuxSessionProvider();

// Cross-platform binary discovery via Bun.which (handles PATHEXT on Windows).
function whichSync(bin: string): string | null {
  return Bun.which(bin, { PATH: process.env.PATH }) ?? null;
}

/** Manual install instruction for ttyd when auto-download is unavailable. */
function ttydManualInstall(): string {
  return process.platform === "darwin"
    ? "brew install ttyd"
    : process.platform === "win32"
      ? "winget install tsl0922.ttyd    # or download from https://github.com/tsl0922/ttyd/releases"
      : "sudo apt-get install -y ttyd    # or build from source: https://github.com/tsl0922/ttyd";
}

/** Manual install instruction for tmux (package-manager only — never auto-downloaded). */
function tmuxManualInstall(): string {
  return process.platform === "darwin"
    ? "brew install tmux"
    : "sudo apt-get install -y tmux";
}

function createPrereqsRoutes() {
  return new Elysia({ prefix: "/prereqs" })
    .get("/status", () => {
      // ttyd is resolvable from the provider-managed cache (absolute path,
      // immune to the Bun.which PATH snapshot) or PATH. tmux is PATH-only —
      // it's package-manager-installed, never auto-downloaded by this plugin.
      const ttydOk = resolveBinary("ttyd") !== null || !!whichSync("ttyd");
      const tmuxOk = !!whichSync("tmux");
      const missing: Array<{
        name: string;
        kind: "binary";
        requiresSudo: boolean;
      }> = [];
      if (!tmuxOk) {
        missing.push({ name: "tmux", kind: "binary", requiresSudo: true });
      }
      if (!ttydOk) {
        missing.push({ name: "ttyd", kind: "binary", requiresSudo: false });
      }
      return { satisfied: missing.length === 0, missing };
    })
    .post("/install", async () => {
      const installed: string[] = [];
      const pendingSudo: Array<{
        name: string;
        command: string;
        reason: string;
      }> = [];
      const errors: string[] = [];

      // tmux: package-manager only — always defer to a sudo instruction.
      if (!whichSync("tmux")) {
        pendingSudo.push({
          name: "tmux",
          command: tmuxManualInstall(),
          reason: "tmux is required for the tmux session backend.",
        });
      }

      // ttyd: auto-download the static binary into the agent cache (no sudo —
      // the cache lives under the user's home dir). Already resolvable? skip.
      if (resolveBinary("ttyd") || whichSync("ttyd")) {
        // nothing to do for ttyd
      } else {
        try {
          await installBinary({
            name: "ttyd",
            downloads: TTYD_DOWNLOADS,
            versionMatcher: "ttyd version",
          });
          installed.push("ttyd");
        } catch (err) {
          // Auto-download failed (offline, unsupported arch — e.g. macOS,
          // which ships no static ttyd binary). Fall back to a manual
          // instruction so the operator can still recover.
          const message = err instanceof Error ? err.message : String(err);
          pendingSudo.push({
            name: "ttyd",
            command: ttydManualInstall(),
            reason: `ttyd auto-download failed: ${message}`,
          });
          errors.push(message);
        }
      }

      return {
        ok: errors.length === 0,
        installed,
        pendingSudo,
        errors,
      };
    })
    .post("/uninstall", () => ({ ok: true }));
}

/**
 * Plugin contract V2 factory. The agent calls this once per profile at
 * load time. Lifecycle hooks and the VibePlugin object are constructed
 * fresh per-call so that any per-profile context can be captured if
 * needed in the future. The underlying provider is a process-wide
 * singleton (see comment above) since tmux/ttyd PIDs are global.
 */
export const createPlugin: VibePluginFactory = (
  _ctx: ProfileContext,
): VibePlugin => {
  // Lifecycle hooks via SDK — auto-emits `<plugin>.ready` telemetry,
  // skips init on Windows (tmux is POSIX-only), delegates to provider.
  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    skipPlatforms: ["win32"],
    telemetryEventName: `${PLUGIN_NAME}.ready`,
    onInit: async (services: HostServices) => {
      // Provider registration via SDK — graceful no-op when registry absent.
      new ProviderRegistry(services).registerProvider(
        "session",
        PROVIDER_NAME,
        provider,
      );
      // Plugin-specific ready emit (preserves prior `session.provider.ready` event).
      new TelemetryEmitter(PLUGIN_NAME, PLUGIN_VERSION, services).emit(
        "session.provider.ready",
        { provider: "tmux" },
      );
      await provider.init(services);
    },
    onShutdown: async () => {
      await provider.shutdown({ reason: "shutdown" });
    },
    // `vibe nuke` runs this while the daemon is still up, so the provider
    // singleton + its in-memory ttyd PID map are reachable. Reap every
    // terminal-server (ttyd) process this plugin spawned and wipe its
    // storage namespace. We stay conservative about tmux — the user's tmux
    // server and sessions are left alone. The agent never names tmux/ttyd;
    // that knowledge lives here.
    onNuke: async (_hostServices: HostServices, ctx) => {
      if (ctx.dryRun) {
        return {
          reaped: ["ttyd terminal servers + session-tmux storage"],
        };
      }
      const { terminalsReaped } = await provider.nuke();
      return {
        reaped: [
          `${terminalsReaped} ttyd terminal server${terminalsReaped === 1 ? "" : "s"} + session-tmux storage`,
        ],
      };
    },
  });

  return {
    capabilities: {
      storage: "rw",
      subprocess: true,
      telemetry: true,
    },
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "Tmux + ttyd session provider — manages terminal sessions via tmux and exposes web terminals via ttyd",
    tags: ["backend", "provider"],
    apiPrefix: "/api/session-tmux",

    prerequisites: [
      {
        name: "tmux",
        kind: "binary",
        requiresSudo: true,
      },
      {
        name: "ttyd",
        kind: "binary",
        requiresSudo: false,
      },
    ],

    createRoutes: () => createPrereqsRoutes(),
    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
    onNuke: lifecycle.onNuke,
  };
};

export type {
  SessionProvider,
  SessionProviderCapabilities,
  SessionConfig,
  SessionInfo,
  SessionStatus,
  TerminalInfo,
  HealthCheckResult,
  SystemSessionInfo,
  SystemTerminalInfo,
};
