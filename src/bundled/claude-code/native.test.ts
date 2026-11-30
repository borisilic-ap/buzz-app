import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type {
  HostProcess,
  HostProcessOptions,
} from "../../features/host/service";
import { fsHost } from "./claude-testing";
import { withNative, type NativeHost } from "./native";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true });
});

function disk(files: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "claude-native-"));
  homes.push(home);
  for (const [path, content] of Object.entries(files)) {
    const full = join(home, ".claude/projects/p", path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return home;
}

const started: HostProcess = Object.freeze({
  write: async () => undefined,
  end: async () => undefined,
  kill: async () => undefined,
  exited: Promise.resolve(0),
});

async function output(
  spawn: ReturnType<typeof withNative>,
  id: string,
  options: HostProcessOptions = {},
) {
  let stdout = "";
  let stderr = "";
  const process = await spawn(id, {
    ...options,
    onStdout: (data) => {
      stdout += data;
    },
    onStderr: (data) => {
      stderr += data;
    },
  });
  return { code: await process.exited, stdout, stderr };
}

it("starts the version in use, and reads it again once when another build pruned it", async () => {
  const spawn = vi.fn(async (_id: string, options?: HostProcessOptions) => {
    if (options?.version === "1.0.0") throw new Error("not-installed");
    return started;
  });
  const current = vi
    .fn()
    .mockResolvedValueOnce("1.0.0")
    .mockResolvedValue("1.0.1");
  const host = {
    ...fsHost(disk()),
    managed: { ...fsHost("").managed, current },
  } as NativeHost;
  await withNative(spawn, host)("claude", { args: ["--version"] });
  expect(spawn.mock.calls.map(([, options]) => options?.version)).toEqual([
    "1.0.0",
    "1.0.1",
  ]);
});

it("answers as a missing launcher would when Buzz has no copy, or the one named is gone", async () => {
  const spawn = vi.fn(async () => {
    throw new Error("not-installed");
  });
  const host = fsHost(disk());
  expect((await output(withNative(spawn, host), "claude")).code).toBe(127);
  expect(
    (await output(withNative(spawn, host), "claude", { version: "2.0.0" }))
      .code,
  ).toBe(127);
  expect(spawn).toHaveBeenCalledTimes(1);
});

it("lists, finds the first prompt and pages a project as find, grep and dd did", async () => {
  const prompt = String.raw`{"message":"Session scope: thread\nChannel: dev (#c)\nThread root: ${"a".repeat(64)}\n"}`;
  const home = disk({
    "s.jsonl": `{"type":"summary"}\n${prompt}\n`,
    "sub/agent.jsonl": "{}\n",
    "x.txt": "",
  });
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(join(home, ".claude/projects/p/sub/agent.jsonl"), old, old);
  const spawn = withNative(async () => started, fsHost(home));
  const cwd = "~/.claude/projects/p";
  const listed = (await output(spawn, "list", { cwd })).stdout
    .split("\n")
    .filter(Boolean)
    .sort();
  expect(listed).toEqual(["./s.jsonl", "./sub/agent.jsonl"]);
  expect(
    (await output(spawn, "list", { cwd, args: ["-mmin", "-5"] })).stdout,
  ).toBe("./s.jsonl\n");
  expect(
    (await output(spawn, "starts", { cwd, args: ["s.jsonl"] })).stdout,
  ).toBe(
    `s.jsonl:Session scope: thread\ns.jsonl:Channel: dev (#c)\ns.jsonl:Thread root: ${"a".repeat(64)}\n`,
  );
  expect(
    (await output(spawn, "starts", { cwd, args: ["sub/agent.jsonl"] })).code,
  ).toBe(1);
  expect(
    (await output(spawn, "starts", { cwd, args: ["gone.jsonl"] })).code,
  ).toBe(2);
  const page = await output(spawn, "read-page", {
    cwd,
    args: ["s.jsonl", "0", "1"],
  });
  expect(atob(page.stdout)).toBe(`{"type":"summary"}\n${prompt}\n`);
  expect(
    (await output(spawn, "size", { cwd, args: ["s.jsonl"] })).stdout,
  ).toMatch(/^\d+ s\.jsonl\n$/);
});

it("lists nothing, without creating it, for a workspace with no project folder yet", async () => {
  const home = disk();
  const spawn = withNative(async () => started, fsHost(home));
  const listed = await output(spawn, "list", {
    cwd: "~/.claude/projects/fresh",
  });
  expect(listed).toMatchObject({ stdout: "", code: 0 });
  expect(existsSync(join(home, ".claude/projects/fresh"))).toBe(false);
});

it("downloads the release named for the platform, and keeps protected agents' copy when switching", async () => {
  const install = vi.fn(async () => "installed" as const);
  const use = vi.fn(async () => ({ previous: null, pruned: [], skipped: [] }));
  const base = fsHost(disk());
  const host = { ...base, managed: { ...base.managed, install, use } };
  const spawn = withNative(async () => started, host);
  await output(spawn, "install", {
    args: ["2.1.300", "win32-x64", "f".repeat(64)],
  });
  await output(spawn, "use", { args: ["2.1.300"] });
  expect(install).toHaveBeenCalledWith("claude", {
    version: "2.1.300",
    url: "https://downloads.claude.ai/claude-code-releases/2.1.300/win32-x64/claude.exe",
    sha256: "f".repeat(64),
  });
  expect(use).toHaveBeenCalledWith("claude", "2.1.300", {
    keep: ["2.1.305"],
    lock: ".lock",
  });
  expect((await output(spawn, "platform")).stdout).toBe("Darwin arm64\n");
});

it("stops waiting on a step that is killed", async () => {
  const base = fsHost(disk());
  const host = {
    ...base,
    managed: {
      ...base.managed,
      install: () => new Promise<never>(() => undefined),
    },
  };
  const step = await withNative(async () => started, host)("install", {
    args: ["1.0.0", "darwin-arm64", "f".repeat(64)],
  });
  await step.kill();
  expect(await step.exited).toBeNull();
});
