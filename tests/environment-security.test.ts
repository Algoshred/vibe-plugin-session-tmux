import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyTmuxSessionEnvironment,
  buildTmuxEnvWrapperArgs,
  sanitizeSessionEnvironment,
  tmuxQuoteValue,
  writeSelfUnlinkingEnvFile,
} from "../src/env-security.js";
import { createPlugin, type SessionProvider } from "../src/index.js";

describe("BOFF-25788: tmux secure environment injection", () => {
  const originalSpawnSync = Bun.spawnSync;

  afterEach(() => {
    Bun.spawnSync = originalSpawnSync;
  });

  it("rejects blocked keys, invalid names, and NUL bytes without leaking values", () => {
    const secretVal = ["tmux", "secret", "val", "101"].join("-");
    for (const key of [
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "DYLD_INSERT_LIBRARIES",
      "DYLD_LIBRARY_PATH",
      "NODE_OPTIONS",
      "BUN_OPTIONS",
      "BASH_ENV",
      "ENV",
      "IFS",
      "PROMPT_COMMAND",
      "PS4",
      "__proto__",
    ]) {
      expect(() => sanitizeSessionEnvironment({ [key]: secretVal })).toThrow(
        /not allowed/i,
      );
    }

    expect(() => sanitizeSessionEnvironment({ "BAD-KEY": secretVal })).toThrow(
      /Invalid environment variable name/,
    );

    let caught = "";
    try {
      sanitizeSessionEnvironment({ GOOD_KEY: `${secretVal}\0tail` });
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).toContain("invalid characters");
    expect(caught).not.toContain(secretVal);
  });

  it("never passes secret values in tmux argv and never persists them in session metadata", async () => {
    const spawnCalls: string[][] = [];
    const persisted = new Map<string, string>();
    const logs: unknown[] = [];

    let registeredProvider: SessionProvider | null = null;
    const plugin = createPlugin({} as never);
    await plugin.onServerStart?.(
      {} as never,
      {
        serviceRegistry: {
          registerProvider: (
            _type: string,
            provider: SessionProvider,
            _name: string,
          ) => {
            registeredProvider = provider;
          },
          unregisterProvider: () => undefined,
        },
        logger: {
          debug: (...a: unknown[]) => logs.push(a),
          info: (...a: unknown[]) => logs.push(a),
          warn: (...a: unknown[]) => logs.push(a),
          error: (...a: unknown[]) => logs.push(a),
        },
        storage: {
          async get<T>(ns: string, key: string): Promise<T | null> {
            const raw = persisted.get(`${ns}:${key}`);
            return raw ? (JSON.parse(raw) as T) : null;
          },
          async set<T>(ns: string, key: string, value: T): Promise<void> {
            persisted.set(`${ns}:${key}`, JSON.stringify(value));
          },
          async delete(ns: string, key: string): Promise<boolean> {
            return persisted.delete(`${ns}:${key}`);
          },
        },
      } as never,
    );

    expect(registeredProvider).not.toBeNull();

    let createdEnvFile: string | null = null;
    Bun.spawnSync = ((cmd: string[]) => {
      spawnCalls.push(cmd);
      // Track env file path passed to wrapper so we can clean up after mocked run
      const idx = cmd.indexOf("_");
      if (idx > 0 && cmd[idx + 1]) {
        createdEnvFile = cmd[idx + 1]!;
      }
      if (cmd[0] === "tmux" && cmd[1] === "has-session") {
        return {
          exitCode: 1,
          stdout: Buffer.from(""),
          stderr: Buffer.from(""),
        } as ReturnType<typeof Bun.spawnSync>;
      }
      return {
        exitCode: 0,
        stdout: Buffer.from("12345\n"),
        stderr: Buffer.from(""),
      } as ReturnType<typeof Bun.spawnSync>;
    }) as typeof Bun.spawnSync;

    const secretVal = ["tmux", "argv", "secret", "777"].join("-");
    try {
      const info = await registeredProvider!.create({
        id: "abcdef12",
        name: "tmux-secret-test",
        environment: {
          VIBE_SECRET_TOKEN: secretVal,
          APP_ENV: "production",
        },
      });

      // Assert no tmux invocation ever received the secret value on argv
      for (const cmd of spawnCalls) {
        expect(cmd.join(" ")).not.toContain(secretVal);
        expect(cmd).not.toContain("set-environment");
        expect(cmd).not.toContain("-e");
      }

      // Assert source-file WAS called for session-level environment
      expect(
        spawnCalls.some((c) => c[0] === "tmux" && c[1] === "source-file"),
      ).toBe(true);

      // Assert wrapper was used on new-session
      const newSessCall = spawnCalls.find(
        (c) => c[0] === "tmux" && c[1] === "new-session",
      );
      expect(newSessCall).toBeDefined();
      expect(newSessCall).toContain("/bin/sh");

      // Assert returned SessionInfo, persisted store, and logs contain ZERO secret values
      expect(JSON.stringify(info)).not.toContain(secretVal);
      expect(info.metadata).not.toHaveProperty("environment");
      expect([...persisted.values()].join("\n")).not.toContain(secretVal);
      expect(JSON.stringify(logs)).not.toContain(secretVal);
    } finally {
      if (createdEnvFile) {
        rmSync(join(createdEnvFile, ".."), { recursive: true, force: true });
      }
    }
  });

  it("writes 0600 env file inside 0700 dir and applyTmuxSessionEnvironment unlinks conf file immediately", () => {
    const secretVal = ["file", "perm", "secret", "88"].join("-");
    const bundle = writeSelfUnlinkingEnvFile({ SECRET_KEY: secretVal });
    try {
      expect(statSync(bundle.dir).mode & 0o777).toBe(0o700);
      expect(statSync(bundle.filePath).mode & 0o777).toBe(0o600);
    } finally {
      bundle.cleanup();
    }
    expect(existsSync(bundle.filePath)).toBe(false);

    let seenConfPath = "";
    applyTmuxSessionEnvironment("vibe-test", { MY_VAR: secretVal }, (args) => {
      expect(args[0]).toBe("source-file");
      seenConfPath = args[1] ?? "";
      expect(args.join(" ")).not.toContain(secretVal);
      expect(existsSync(seenConfPath)).toBe(true);
      expect(statSync(seenConfPath).mode & 0o777).toBe(0o600);
      return true;
    });
    expect(seenConfPath).not.toBe("");
    expect(existsSync(seenConfPath)).toBe(false);
  });

  it("tmuxQuoteValue safely quotes single quotes, dollars, and newlines", () => {
    const q = tmuxQuoteValue("a'b$HOME\nc");
    expect(q).toBe(`'a'"'"'b$HOME'"\\n"'c'`);
  });

  const tmuxAvailable =
    Bun.spawnSync(["tmux", "-V"], { stdout: "ignore", stderr: "ignore" })
      .exitCode === 0;

  it.skipIf(!tmuxAvailable)(
    "injects env into initial shell AND subsequent windows on an already-running tmux server with zero scrollback/disk leak",
    async () => {
      const sock = `vibenvtest${process.pid}`;
      const session = `vibe-env-${process.pid}`;
      const secretVal = `s3cr'et"$HOME\\x\nline2 with spaces`;
      const t = (args: string[]) =>
        Bun.spawnSync(["tmux", "-L", sock, ...args], {
          stdout: "pipe",
          stderr: "pipe",
        });
      const envBundle = writeSelfUnlinkingEnvFile({
        VIBE_TEST_SECRET: secretVal,
      });
      const out1 = join(tmpdir(), `tmux-pane0-${process.pid}`);
      const out2 = join(tmpdir(), `tmux-win2-${process.pid}`);
      try {
        // Start tmux server BEFORE creating target session (hardest case)
        t(["new-session", "-d", "-s", "preexisting"]);

        const createRes = t([
          "new-session",
          "-d",
          "-s",
          session,
          ...buildTmuxEnvWrapperArgs(envBundle.filePath, "/bin/sh"),
        ]);
        expect(createRes.exitCode).toBe(0);

        applyTmuxSessionEnvironment(
          session,
          { VIBE_TEST_SECRET: secretVal },
          (args) => t(args).exitCode === 0,
        );

        await Bun.sleep(400);
        // Self-unlinking env file must already be deleted from disk
        expect(existsSync(envBundle.filePath)).toBe(false);

        // Verify initial pane shell (pane 0) received exact env var
        t([
          "send-keys",
          "-t",
          session,
          `printf '%s' "$VIBE_TEST_SECRET" > ${out1}`,
          "Enter",
        ]);
        await Bun.sleep(300);
        expect(await Bun.file(out1).text()).toBe(secretVal);

        // Verify capture-pane does NOT leak the secret value or export command
        const captured = t([
          "capture-pane",
          "-t",
          session,
          "-p",
        ]).stdout.toString();
        expect(captured).not.toContain("s3cr");
        expect(captured).not.toContain("export VIBE_TEST_SECRET");

        // Verify subsequent window ALSO inherits exact env var via source-file
        t([
          "new-window",
          "-t",
          session,
          "/bin/sh",
          "-c",
          `printf '%s' "$VIBE_TEST_SECRET" > ${out2}`,
        ]);
        await Bun.sleep(300);
        expect(await Bun.file(out2).text()).toBe(secretVal);
      } finally {
        t(["kill-server"]);
        envBundle.cleanup();
        rmSync(out1, { force: true });
        rmSync(out2, { force: true });
      }
    },
  );
});
