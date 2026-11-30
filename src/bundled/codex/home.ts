/**
 * `codex.sh`'s home steps that only move files: adopting a thread, and on
 * Windows, where Buzz's home can't link to the shared files, keeping its
 * copies of them in step. Written against the host's planned write commands
 * (`HomeFiles`); nothing here reads a link, so the host refuses one wherever
 * a path is opened.
 */

/** A file's size and modification time, or `null` when it is missing. The
 * host refuses a link or reparse point at `path`. */
export type HomeStat = Readonly<{ size: number; mtimeMs: number }> | null;

/** The host's planned file commands. Every write goes to a fresh temp file
 * beside `to`, then replaces it. */
export type HomeFiles = Readonly<{
  stat(path: string): Promise<HomeStat>;
  readFile(path: string): Promise<Uint8Array>;
  /** Writes `bytes` to `path`, replacing it whole. */
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
  /** Copies `from` to `to`. `keepMtime` gives `to` the time of `from`;
   * `ensureTrailingNewline` ends an unfinished last line; `noClobber`
   * publishes only when `to` doesn't exist, returning `false` if it did. */
  copyFile(
    from: string,
    to: string,
    options?: Readonly<{
      keepMtime?: boolean;
      noClobber?: boolean;
      ensureTrailingNewline?: boolean;
    }>,
  ): Promise<boolean>;
  /** Removes a file or folder; a missing one is not an error. */
  remove(path: string): Promise<void>;
  /** Files under `dir`, at any depth, whose names end in `suffix`; links are
   * not followed. */
  listFiles(
    dir: string,
    options: Readonly<{ suffix: string }>,
  ): Promise<readonly Readonly<{ path: string }>[]>;
  /** Names of the entries directly in `dir`. */
  entries(dir: string): Promise<readonly string[]>;
}>;

/** `base` and `parts`, joined with the separator `base` uses. */
export function join(base: string, ...parts: string[]): string {
  const sep = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return [base.replace(/[\\/]+$/, ""), ...parts].join(sep);
}

/**
 * Copies the thread Buzz saved in the shared home into Buzz's, as `adopt`
 * did. Never over a copy Buzz already continued, here or in another build.
 * Returns the copies made.
 */
export async function adoptThread(
  files: HomeFiles,
  home: string,
  shared: string,
  thread: string,
): Promise<string[]> {
  if (!/^[0-9A-Za-z-]+$/.test(thread)) throw new Error("Invalid thread");
  const sessions = join(shared, "sessions");
  const found = await files.listFiles(sessions, {
    suffix: `-${thread}.jsonl`,
  });
  const copies: string[] = [];
  for (const { path } of found) {
    const rest = path.slice(sessions.length + 1).split(/[\\/]/);
    // `sessions/YYYY/MM/DD/rollout-…-<thread>.jsonl`, as the glob matched.
    if (rest.length !== 4 || !rest[3]?.startsWith("rollout-")) continue;
    const copy = join(home, "sessions", ...rest);
    if (await files.stat(copy)) continue;
    const made = await files.copyFile(path, copy, {
      keepMtime: true,
      noClobber: true,
      ensureTrailingNewline: true,
    });
    if (made) copies.push(copy);
  }
  return copies;
}

const SYNCED = ".synced";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function synced(files: HomeFiles, home: string) {
  const path = join(home, SYNCED);
  if (!(await files.stat(path))) return undefined;
  const value = Number(decoder.decode(await files.readFile(path)).trim());
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Windows only, under `codex-home.lock`: makes Buzz's `auth.json` and the
 * shared one agree, as Unix's link and handback do. `.synced` holds the time
 * of the home copy Buzz last made agree, so a different time means Codex
 * wrote it.
 * 1. Hand back a sign-in Codex wrote here unless the shared one is newer,
 *    so a refreshed, single-use token is never lost.
 * 2. Copy the shared sign-in in, or remove the home one after a sign-out.
 * An empty file is one still being written, and never copied.
 */
export async function syncSignIn(
  files: HomeFiles,
  home: string,
  shared: string,
): Promise<void> {
  const ours = join(home, "auth.json");
  const theirs = join(shared, "auth.json");
  const mark = join(home, SYNCED);
  const record = (mtimeMs: number) =>
    files.writeFile(mark, encoder.encode(`${mtimeMs}\n`));

  let local = await files.stat(ours);
  let remote = await files.stat(theirs);
  let last = await synced(files, home);
  if (
    local &&
    local.size > 0 &&
    local.mtimeMs !== last &&
    !(remote && remote.mtimeMs > local.mtimeMs)
  ) {
    await files.copyFile(ours, theirs, { keepMtime: true });
    await record(local.mtimeMs);
    last = local.mtimeMs;
    remote = await files.stat(theirs);
  }

  if (!remote) {
    await files.remove(ours);
    await files.remove(mark);
    return;
  }
  if (remote.size === 0) return;
  local = await files.stat(ours);
  if (local?.mtimeMs === remote.mtimeMs && last === remote.mtimeMs) return;
  await files.copyFile(theirs, ours, { keepMtime: true });
  await record(remote.mtimeMs);
}

/** Windows only: copies `config.toml` and `AGENTS.md` in when the shared copy
 * is newer. Buzz's copies are never handed back. */
export async function syncSettings(
  files: HomeFiles,
  home: string,
  shared: string,
): Promise<void> {
  for (const name of ["config.toml", "AGENTS.md"]) {
    const from = join(shared, name);
    const source = await files.stat(from);
    if (!source || source.size === 0) continue;
    const to = join(home, name);
    const copy = await files.stat(to);
    if (copy && copy.mtimeMs >= source.mtimeMs) continue;
    await files.copyFile(from, to, { keepMtime: true });
  }
}

const KEYRING =
  /^[ \t]*cli_auth_credentials_store[ \t]*=[ \t]*["']keyring["']/m;

/** Whether the shared settings keep sign-ins in the keyring. */
export async function usesKeyring(
  files: HomeFiles,
  shared: string,
): Promise<boolean> {
  const path = join(shared, "config.toml");
  if (!(await files.stat(path))) return false;
  return KEYRING.test(decoder.decode(await files.readFile(path)));
}

export type SignInHost = Readonly<{
  files: HomeFiles;
  /** Buzz's data folder, where the temporary sign-in home is made. */
  data: string;
  /** Makes Buzz's private folder `name` beside its data. */
  privateFolder(name: string): Promise<string>;
  /** Takes `codex-home.lock`; resolves to its release. */
  lock(): Promise<() => Promise<void>>;
  /** Runs `codex login` with `CODEX_HOME` set to `home`; resolves whether it
   * signed in. */
  login(home: string): Promise<boolean>;
}>;

const LOGIN_PREFIX = "codex-login-";

/**
 * Windows `login`. With the keyring, Codex signs in under Buzz's own home.
 * Otherwise `codex login` signs out the `auth.json` it finds first, so it
 * runs in a temporary home holding only the settings; a cancelled sign-in
 * leaves the shared one working. A new sign-in moves into Buzz's home and
 * both phases of `syncSignIn` hand it to the shared one.
 */
export async function signIn(
  host: SignInHost,
  home: string,
  shared: string,
): Promise<boolean> {
  const { files } = host;
  if (await usesKeyring(files, shared)) return host.login(home);
  const unlock = await host.lock();
  try {
    for (const name of await files.entries(host.data)) {
      if (name.startsWith(LOGIN_PREFIX))
        await files.remove(join(host.data, name));
    }
    const tag = crypto.randomUUID().replaceAll("-", "");
    const temp = await host.privateFolder(`${LOGIN_PREFIX}${tag}`);
    try {
      const config = join(shared, "config.toml");
      if (await files.stat(config))
        await files.copyFile(config, join(temp, "config.toml"));
      if (!(await host.login(temp))) return false;
      const made = join(temp, "auth.json");
      const stat = await files.stat(made);
      if (!stat || stat.size === 0) return false;
      await files.copyFile(made, join(home, "auth.json"), { keepMtime: true });
      await syncSignIn(files, home, shared);
      return true;
    } finally {
      await files.remove(temp);
    }
  } finally {
    await unlock();
  }
}
