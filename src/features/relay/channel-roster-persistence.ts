import { byteSize } from "./budget";
import { createCacheDatabase } from "./cache-idb";
import { eventDto, newer, tag, type RelayEvent } from "./events";

const CHANNELS = "channels";
const MANIFEST = "manifest";
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_AGE = 24 * 60 * 60 * 1000;
const REFRESH = 10 * 60 * 1000;

type SavedDiscovery = {
  savedAt: number;
  relayAuthor: string;
  events: unknown[];
};

export type LegacyRoster = {
  discovery?: SavedDiscovery;
  rosterEpoch?: string;
};

type Source = Pick<SavedDiscovery, "savedAt" | "relayAuthor">;
type Manifest = Source & {
  scope: string;
  epoch: string;
  bytes: number;
  count: number;
};

type Channel = {
  scope: string;
  channelId: string;
  events: readonly RelayEvent[];
  bytes: number;
};

function usable(saved: Manifest | undefined, now: number): saved is Manifest {
  return (
    !!saved &&
    Number.isFinite(saved.savedAt) &&
    saved.savedAt <= now &&
    now - saved.savedAt <= MAX_AGE &&
    Number.isSafeInteger(saved.bytes) &&
    saved.bytes >= 0 &&
    saved.bytes <= MAX_BYTES
  );
}

function legacyChannels(saved: SavedDiscovery) {
  const channels = new Map<string, RelayEvent[]>();
  if (!Array.isArray(saved.events) || byteSize(saved) > MAX_BYTES)
    return channels;
  for (const value of saved.events) {
    const event = value as RelayEvent;
    if (!Array.isArray(event?.tags)) continue;
    if (event.kind !== 9007 && event.pubkey !== saved.relayAuthor) continue;
    const coordinate = event.kind === 9007 ? "h" : "d";
    const id = event.tags.find(
      (entry) => Array.isArray(entry) && entry[0] === coordinate,
    )?.[1];
    if (typeof id !== "string" || !id) continue;
    const events = channels.get(id);
    if (event.kind === 39002) channels.set(id, [event]);
    else if (event.kind === 39000 || event.kind === 9007) events?.push(event);
  }
  // Restore still verifies every record before it can authorize a cache hit.
  return channels;
}

function mergeEvents(
  events: readonly RelayEvent[],
  old: Channel | undefined,
  relayAuthor: string,
) {
  if (!Array.isArray(old?.events)) return events;
  const byKind = new Map(events.map((event) => [event.kind, event]));
  for (const event of old.events as readonly RelayEvent[]) {
    if (!event) continue;
    const incoming = byKind.get(event.kind);
    if (incoming?.id === event.id) continue;
    if (!incoming || newer(incoming, event) === event) {
      try {
        const verified = eventDto(event);
        if (
          verified.kind === 9007
            ? tag(verified, "h") === old.channelId
            : (verified.kind === 39000 || verified.kind === 39002) &&
              verified.pubkey === relayAuthor &&
              tag(verified, "d") === old.channelId
        )
          byKind.set(event.kind, verified);
      } catch {
        // Invalid disk data cannot win against a verified live event.
      }
    }
  }
  return [...byKind.values()];
}

export function createChannelRosterPersistence(
  scope: string,
  legacy: {
    read(): Promise<LegacyRoster | undefined>;
    mark(previous: LegacyRoster | undefined, epoch: string): Promise<boolean>;
  },
) {
  const database = createCacheDatabase("buzz-channel-roster-v1", 1, (db) => {
    db.createObjectStore(CHANNELS, { keyPath: ["scope", "channelId"] });
    db.createObjectStore(MANIFEST, { keyPath: "scope" });
  });
  // A string second key always sorts before an array second key.
  const range = (key: string) => IDBKeyRange.bound([key], [key, []]);
  type State = { epoch: string | undefined; manifest: Manifest | undefined };
  let state: State | undefined;
  let previous: Map<string, string> | undefined;
  let tail = Promise.resolve();
  const signatures = (events: readonly RelayEvent[]) =>
    events.map((event) => event?.id).join();
  function enqueue<T>(work: () => Promise<T>) {
    const result = tail.then(work);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  // The legacy marker and the new records cannot share an IDB transaction.
  // Serialize reconciliation among new builds. The legacy compare in mark()
  // still detects an older build that clears or writes during migration.
  function reconcile<T>(work: () => Promise<T>) {
    return typeof navigator !== "undefined" && navigator.locks
      ? navigator.locks.request(`buzz-channel-roster:${scope}`, work)
      : work();
  }
  function readManifest() {
    return database.transact<Manifest | undefined>(
      "readonly",
      MANIFEST,
      (tx, done, then) => then(tx.objectStore(MANIFEST).get(scope), done),
    );
  }
  function erase() {
    return database.transact<void>("readwrite", [MANIFEST, CHANNELS], (tx) => {
      tx.objectStore(MANIFEST).delete(scope);
      tx.objectStore(CHANNELS).delete(range(scope));
    });
  }

  function commit(
    epoch: string,
    source: Source,
    changes: ReadonlyMap<string, readonly RelayEvent[]>,
    removals: ReadonlySet<string>,
    expected?: Manifest,
    replace = false,
  ) {
    return database.transact<{ manifest: Manifest; skipped: string[] }>(
      "readwrite",
      [MANIFEST, CHANNELS],
      (tx, done, then) => {
        const manifests = tx.objectStore(MANIFEST);
        const channels = tx.objectStore(CHANNELS);
        then(manifests.get(scope), (current: Manifest | undefined) => {
          if (
            !replace &&
            (current
              ? current.epoch !== epoch ||
                (expected && current.relayAuthor !== expected.relayAuthor)
              : expected)
          ) {
            tx.abort();
            return;
          }
          const reset = replace || current?.relayAuthor !== source.relayAuthor;
          if (reset && current) channels.delete(range(scope));
          let bytes = reset ? 0 : (current?.bytes ?? 0);
          let count = reset ? 0 : (current?.count ?? 0);
          const added: Channel[] = [];
          const finish = () => {
            // Apply size changes to existing rows before admitting new ones.
            const skipped: string[] = [];
            for (const row of added) {
              if (bytes + row.bytes > MAX_BYTES) {
                skipped.push(row.channelId);
                continue;
              }
              channels.put(row);
              bytes += row.bytes;
              count++;
            }
            const next = { scope, ...source, epoch, bytes, count };
            manifests.put(next);
            const priorBytes = current?.bytes ?? 0;
            // Evicting other scopes cannot bring an oversized scope under budget.
            if (
              bytes <= MAX_BYTES &&
              (bytes > priorBytes || priorBytes > MAX_BYTES)
            )
              then(manifests.getAll(), (rows: Manifest[]) => {
                let total = rows.reduce((sum, row) => sum + row.bytes, 0);
                for (const row of rows.sort((a, b) => a.savedAt - b.savedAt)) {
                  if (total <= MAX_BYTES) break;
                  if (row.scope === scope) continue;
                  manifests.delete(row.scope);
                  channels.delete(range(row.scope));
                  total -= row.bytes;
                }
              });
            done({ manifest: next, skipped });
          };
          const setChannel = (channelId: string, old: Channel | undefined) => {
            const events = changes.get(channelId);
            if (!events) {
              if (old) {
                channels.delete([scope, channelId]);
                bytes -= old.bytes;
                count--;
              }
              return;
            }
            const merged = mergeEvents(events, old, source.relayAuthor);
            const row = { scope, channelId, events: merged };
            const entry = { ...row, bytes: byteSize(row) };
            if (old) {
              channels.put(entry);
              bytes += entry.bytes - old.bytes;
            } else added.push(entry);
          };
          const ids = new Set([...removals, ...changes.keys()]);
          if (reset) {
            for (const id of ids) setChannel(id, undefined);
            finish();
            return;
          }
          let pending = ids.size;
          if (!pending) finish();
          for (const id of ids)
            then(channels.get([scope, id]), (old: Channel | undefined) => {
              setChannel(id, old);
              if (!--pending) finish();
            });
        });
      },
    );
  }
  async function prepare(forWrite = false): Promise<State> {
    if (state && (!forWrite || state.epoch)) return state;
    state = await reconcile(async () => {
      const data = await legacy.read();
      const current = await readManifest();
      if (data?.discovery !== undefined) {
        const epoch = crypto.randomUUID();
        const saved = data.discovery;
        let manifest: Manifest | undefined;
        if (saved && typeof saved.relayAuthor === "string") {
          ({ manifest } = await commit(
            epoch,
            { relayAuthor: saved.relayAuthor, savedAt: saved.savedAt },
            legacyChannels(saved),
            new Set(),
            undefined,
            true,
          ));
        } else if (current) await erase();
        // A crash before this commit leaves the legacy snapshot authoritative.
        if (!(await legacy.mark(data, epoch)))
          throw new Error("Legacy roster changed during migration");
        return { epoch, manifest };
      }
      const epoch = data?.rosterEpoch;
      if (current && epoch && current.epoch === epoch)
        return { epoch, manifest: current };
      if (current) await erase();
      if (epoch || !forWrite) return { epoch, manifest: undefined };
      const next = crypto.randomUUID();
      if (!(await legacy.mark(data, next)))
        throw new Error("Legacy roster changed during initialization");
      return { epoch: next, manifest: undefined };
    });
    return state;
  }
  async function readChannels(epoch: string, relayAuthor: string, now: number) {
    return database.transact<Channel[] | undefined>(
      "readonly",
      [MANIFEST, CHANNELS],
      (tx, done, then) =>
        then(
          tx.objectStore(MANIFEST).get(scope),
          (saved: Manifest | undefined) => {
            if (saved?.epoch !== epoch || saved.relayAuthor !== relayAuthor)
              return;
            if (!usable(saved, now)) return;
            then(tx.objectStore(CHANNELS).getAll(range(scope)), done);
          },
        ),
    );
  }
  return {
    author: () =>
      enqueue(async () => {
        const { manifest } = await prepare();
        return usable(manifest, Date.now()) ? manifest.relayAuthor : undefined;
      }),
    read: (relayAuthor: string, now: number) =>
      enqueue(async () => {
        // The author preflight may have run before an older build cleared or
        // replaced the legacy row. Check its marker again before using events.
        state = undefined;
        previous = undefined;
        const { epoch, manifest } = await prepare();
        if (
          !epoch ||
          !usable(manifest, now) ||
          manifest.relayAuthor !== relayAuthor
        )
          return;
        const rows = await readChannels(epoch, relayAuthor, now);
        if (!rows) return;
        previous = new Map(
          rows.map(({ channelId, events }) => [channelId, signatures(events)]),
        );
        return rows.flatMap(({ events }) => events);
      }),
    forgetBaseline() {
      previous = undefined;
    },
    write: (
      source: Source,
      snapshot: ReadonlyMap<string, readonly RelayEvent[]>,
      removed: readonly string[],
    ) =>
      enqueue(async () => {
        try {
          const { epoch, manifest } = await prepare(true);
          if (!epoch) throw new Error("Missing roster epoch");
          // A reload may skip hydration. Its first save needs only the
          // saved keys to identify deletions.
          if (!previous && manifest?.relayAuthor === source.relayAuthor)
            previous = await database.transact<Map<string, string>>(
              "readonly",
              CHANNELS,
              (tx, done, then) =>
                then(
                  tx.objectStore(CHANNELS).getAllKeys(range(scope)),
                  (keys) =>
                    done(
                      new Map(
                        keys.map((key) => [(key as [string, string])[1], ""]),
                      ),
                    ),
                ),
            );
          const next = new Map<string, string>();
          const changes = new Map<string, readonly RelayEvent[]>();
          for (const [id, events] of snapshot) {
            const signature = signatures(events);
            next.set(id, signature);
            if (previous?.get(id) !== signature) changes.set(id, events);
          }
          const removals = new Set(
            [...(previous?.keys() ?? []), ...removed].filter(
              (id) => !next.has(id),
            ),
          );
          const age = source.savedAt - (manifest?.savedAt ?? 0);
          if (
            !changes.size &&
            !removals.size &&
            previous &&
            age >= 0 &&
            age < REFRESH
          )
            return;
          const saved = await commit(
            epoch,
            source,
            changes,
            removals,
            manifest,
          );
          for (const id of saved.skipped) next.delete(id);
          previous = next;
          state = { epoch, manifest: saved.manifest };
        } catch (error) {
          state = undefined;
          previous = undefined;
          throw error;
        }
      }),
    clear: (clearLegacy: () => Promise<void>) =>
      enqueue(() =>
        reconcile(async () => {
          state = undefined;
          previous = undefined;
          try {
            await clearLegacy();
          } finally {
            await erase();
          }
        }),
      ),
    usage: async () => (await readManifest())?.bytes ?? 0,
    close: database.close,
  };
}
