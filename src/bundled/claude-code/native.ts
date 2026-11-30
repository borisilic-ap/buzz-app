// The plugin's named steps, done by the host itself on every OS: no `bash`,
// `find`, `grep`, `dd` or `base64` has to be on the computer. Each answers as
// the process it replaces did, so its callers read the same output.
import type {
  Host,
  HostProcess,
  HostProcessOptions,
} from "../../features/host/service";
import type { Spawn } from "./claude";
import { PROTECTED_CLAUDE_VERSION } from "./security";

/** The Buzz copy's folder; keeps protected agents' release. */
const USE = { keep: [PROTECTED_CLAUDE_VERSION], lock: ".lock" } as const;
const RELEASES = "https://downloads.claude.ai/claude-code-releases";
const MIB = 1 << 20;
/** Matches the `starts` search reports, as `grep -o` printed them. */
const STARTS =
  /Session scope: [a-z ]+|Channel: (?:[^\\]|\\[^n])*|Thread root: [0-9a-f]{64}|Agent: [0-9a-f]{64}(?:@[A-Za-z0-9._~%-]+)?|<\/?(?:thread|conversation)-context>/g;

export type NativeHost = Required<
  Pick<
    Host,
    | "managed"
    | "platform"
    | "privateFolder"
    | "envPresent"
    | "readFile"
    | "readFilePage"
    | "stat"
    | "listFiles"
    | "resolveDirectory"
  >
>;

type Output = Readonly<{ stdout?: string; stderr?: string; code: number }>;

/** A step shaped as the process it replaces. Killing it stops the wait,
 * as for a killed process; the host finishes or drops the work itself. */
function finished(
  work: Promise<Output>,
  options: HostProcessOptions | undefined,
): HostProcess {
  let stop!: () => void;
  const killed = new Promise<null>((resolve) => {
    stop = () => resolve(null);
  });
  const done = work.then(
    ({ stdout, stderr, code }) =>
      () => {
        if (stdout) options?.onStdout?.(stdout);
        if (stderr) options?.onStderr?.(stderr);
        return code;
      },
    (error: unknown) => () => {
      options?.onStderr?.(
        `${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 1;
    },
  );
  const exited = Promise.race([done, killed]).then((end) =>
    end === null ? null : end(),
  );
  const none = async () => undefined;
  return Object.freeze({
    write: none,
    end: none,
    kill: async () => stop(),
    exited,
  });
}

const base64 = (bytes: Uint8Array) => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000)
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
};

/** What `uname -sm` printed, which the plugin's platform tables name. */
async function uname(host: NativeHost) {
  const { os, arch } = await host.platform();
  const system =
    { macos: "Darwin", linux: "Linux", windows: "Windows" }[os] ?? os;
  return `${system} ${os === "macos" && arch === "aarch64" ? "arm64" : arch}`;
}

/** The first line of `path` with a match, and its matches, as
 * `grep -m1 -o` found them; read forward a page at a time. */
async function firstStart(host: NativeHost, path: string) {
  let rest = "";
  const decoder = new TextDecoder();
  for (let start = 0; ; start += 32 * MIB) {
    const { bytes } = await host.readFilePage(path, start, start + 32 * MIB);
    const last = bytes.length < 32 * MIB;
    const lines = (rest + decoder.decode(bytes, { stream: !last })).split("\n");
    rest = last ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      const found = line.match(STARTS);
      if (found) return found;
    }
    if (last) return [];
  }
}

/** Runs the plugin's steps natively, and `claude` as Buzz's copy: the version
 * `options.version` names, or the one in use, read again once if another
 * build pruned it as it started. */
export const withNative =
  (spawn: Spawn, host: NativeHost): Spawn =>
  async (id, options) => {
    const args = options?.args ?? [];
    // Resolved once a call, however many files it names.
    let folder: Promise<string> | undefined;
    const at = async (name: string) => {
      folder ??= host.resolveDirectory(options?.cwd ?? "~", { create: false });
      return `${await folder}/${name}`;
    };
    const step = (work: () => Promise<Output>) => finished(work(), options);
    switch (id) {
      case "claude":
        for (let again = false; ; again = true) {
          const version =
            options?.version ?? (await host.managed.current("claude"));
          if (!version)
            return step(async () => ({
              stderr: "Claude is not installed\n",
              code: 127,
            }));
          try {
            return await spawn(id, { ...options, version });
          } catch (error) {
            const gone = String(error).includes("not-installed");
            if (!gone) throw error;
            if (again || options?.version)
              return step(async () => ({
                stderr: "Claude is not installed\n",
                code: 127,
              }));
          }
        }
      case "install":
        return step(async () => {
          const [version = "", platform = "", sha256 = ""] = args;
          const name = platform.startsWith("win32") ? "claude.exe" : "claude";
          const url = `${RELEASES}/${version}/${platform}/${name}`;
          const done = await host.managed.install("claude", {
            version,
            url,
            sha256,
          });
          return {
            stdout:
              done === "already-installed"
                ? `Claude ${version} is already downloaded.\n`
                : "",
            code: 0,
          };
        });
      case "use":
        return step(async () => {
          await host.managed.use("claude", args[0] ?? "", USE);
          return { code: 0 };
        });
      case "review":
        return step(async () => {
          if ((await host.platform()).os !== "macos")
            return { stderr: "Claude security reviews need macOS\n", code: 2 };
          const folder = await host.privateFolder("claude-code-review-home");
          return { stdout: `${folder}\n`, code: 0 };
        });
      case "inherited-headers":
        return step(async () => {
          const set = await host.envPresent(
            "claude",
            "ANTHROPIC_CUSTOM_HEADERS",
            options?.envAgent ? { envAgent: options.envAgent } : {},
          );
          return { stdout: set ? "set\n" : "unset\n", code: 0 };
        });
      case "platform":
        return step(async () => ({
          stdout: `${await uname(host)}\n`,
          code: 0,
        }));
      case "workspace":
        return step(async () => ({
          stdout: `${await host.resolveDirectory(options?.cwd ?? "~")}\n`,
          code: 0,
        }));
      case "read":
        return step(async () => {
          const path = args[0] ?? "";
          const bytes = await host.readFile(path, {
            ...(options?.cwd && { cwd: options.cwd }),
          });
          return { stdout: base64(bytes), code: 0 };
        });
      case "size":
        return step(async () => {
          const path = args[0] ?? "";
          const { size } = await host.stat(await at(path));
          return { stdout: `${size} ${path}\n`, code: 0 };
        });
      case "read-page":
        return step(async () => {
          const [path = "", skip = "0", count = "0"] = args;
          const start = Number(skip) * MIB;
          const { bytes } = await host.readFilePage(
            await at(path),
            start,
            start + Number(count) * MIB,
          );
          return { stdout: base64(bytes), code: 0 };
        });
      case "list":
        return step(async () => {
          const cwd = options?.cwd ?? "~";
          // A workspace with no sessions yet has no project folder, which
          // `find` listed as nothing.
          const folder = await host
            .resolveDirectory(cwd, { create: false })
            .catch((error: unknown) => {
              if (String(error).includes(`Could not find ${cwd}`)) return null;
              throw error;
            });
          if (folder === null) return { stdout: "", code: 0 };
          const root = folder.replace(/[\\/]+$/, "");
          const minutes = args[0] === "-mmin" ? -Number(args[1]) : undefined;
          const since =
            minutes === undefined ? -Infinity : Date.now() - minutes * 60_000;
          const files = await host.listFiles(folder, { suffix: ".jsonl" });
          const lines = files
            .filter((file) => file.mtimeMs >= since)
            .map(
              (file) =>
                `./${file.path.slice(root.length + 1).replaceAll("\\", "/")}\n`,
            );
          return { stdout: lines.join(""), code: 0 };
        });
      case "starts":
        return step(async () => {
          let stdout = "";
          let stderr = "";
          let found = false;
          for (const path of args) {
            try {
              for (const match of await firstStart(host, await at(path))) {
                stdout += `${path}:${match}\n`;
                found = true;
              }
            } catch (error) {
              stderr += `${path}: ${error instanceof Error ? error.message : String(error)}\n`;
            }
          }
          // As grep exited: 2 when a file could not be read, 1 for no match.
          return { stdout, stderr, code: stderr ? 2 : found ? 0 : 1 };
        });
      default:
        return spawn(id, options);
    }
  };
