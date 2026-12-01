import { createCacheDatabase, type CacheThen } from "./cache-idb";
import { byteSize } from "./budget";
import {
  createChannelRosterPersistence,
  type LegacyRoster,
} from "./channel-roster-persistence";
import type { SidebarPreferences } from "./sidebar-preferences";
/** Device-local resume data, never proof of current access or permission to write. */
export type SavedStartup = LegacyRoster & {
  /** The verified-profile authority last observed, `null` once disabled, so
   * a cached session can show saved verified names before discovery. */
  verifiedProfiles?: unknown;
  preferences?: { savedAt: number; data: SidebarPreferences };
};
/** Signed wire records only. The owner re-verifies before displaying cached history.
 * A cache hit is never authority for current membership or freshness. No keys/tokens are persisted. */
export type SavedHead = {
  channelId: string;
  savedAt: number;
  events: unknown[];
  /** Membership notices among the events, read apart from them. */
  notices?: unknown[];
  profiles: unknown[];
};
export interface HeadPersistence {
  read(): Promise<SavedHead[]>;
  readStartup?(): Promise<SavedStartup | undefined>;
  writeStartup?(patch: SavedStartup): Promise<void>;
  roster?: Pick<
    ReturnType<typeof createChannelRosterPersistence>,
    "author" | "read" | "write" | "forgetBaseline"
  >;
  /** Signed kind 0 and verified-profile (30382) events mirrored from the profile directory. */
  readProfiles?(): Promise<unknown[]>;
  /** Saves `events`, then the `optional` events that fit in the room the
   * startup store leaves, whole and in order; the earliest give way first. */
  writeProfiles?(
    events: readonly unknown[],
    optional?: readonly unknown[],
  ): Promise<void>;
  write(head: SavedHead): Promise<void>;
  remove(channelId: string): Promise<void>;
  retain(channelIds: readonly string[]): Promise<void>;
  clear(): Promise<void>;
  /** Bytes saved for this viewer and relay, as recorded when each was written. */
  usage?(): Promise<number>;
  close(): void;
}
const DB = "buzz-channel-heads-v1";
const STORE = "heads";
const STARTUP = "startup";
const MIRROR = ":profiles";
type StartupRow = { key: string; bytes: number; savedAt: number };
/** Optional profile mirrors give way before any saved roster. */
const mirror = (row: { key: string }) => Number(row.key.endsWith(MIRROR));
/** The largest row saved; a larger one is not written at all. */
export const MAX_BYTES = 8 * 1024 * 1024;
const MAX_HEADS = 64;
const MAX_AGE = 24 * 60 * 60 * 1000;
type HeadMeta = { key: string; bytes: number; savedAt: number };
type Record = SavedHead & HeadMeta & { scope: string };
type ScopedRow = Pick<Record, "scope" | "channelId"> & { key: IDBValidKey };

// History keys are strings. Array keys let us load the metadata on its own
// without changing the database version that older builds open.
const historyKeys = () => IDBKeyRange.upperBound([], true);
const metadataKeys = () => IDBKeyRange.lowerBound([]);

function putHeadMeta(
  store: IDBObjectStore,
  { key, bytes, savedAt, scope, channelId }: Record,
) {
  store.put({
    key: [key],
    scope,
    channelId,
    // Older builds can clear these rows by scope. Their writes expire every
    // metadata row, so an older same-key write also invalidates the budget.
    savedAt: Number.NEGATIVE_INFINITY,
    bytes: 0,
    head: { key, bytes, savedAt } satisfies HeadMeta,
  });
}

function deleteHead(store: IDBObjectStore, key: string) {
  store.delete(key);
  store.delete([key]);
}

export function createHeadPersistence(
  viewer: string,
  relay: string,
): HeadPersistence {
  const scope = `${viewer}:${relay}`;
  const profiles = `${scope}${MIRROR}`;
  const database = createCacheDatabase(DB, 2, (db) => {
    for (const name of [STORE, STARTUP])
      if (!db.objectStoreNames.contains(name))
        db.createObjectStore(name, { keyPath: "key" });
  });
  /** Keep the startup store, across identities, within its byte budget.
   * Optional profile mirrors give way before any saved roster. */
  function prune(store: IDBObjectStore, then: CacheThen) {
    then(store.getAll(), (rows: StartupRow[]) => evict(store, rows));
  }
  function evict(store: IDBObjectStore, rows: StartupRow[]) {
    let total = 0;
    for (const row of rows.sort(
      (a, b) => mirror(a) - mirror(b) || b.savedAt - a.savedAt,
    )) {
      total += row.bytes;
      if (total > MAX_BYTES) store.delete(row.key);
    }
  }
  function transact<T>(
    mode: IDBTransactionMode,
    work: (
      store: IDBObjectStore,
      done: (value: T) => void,
      then: CacheThen,
    ) => void,
    name = STORE,
  ) {
    return database.transact<T>(mode, name, (tx, done, then) =>
      work(tx.objectStore(name), done, then),
    );
  }
  const readStartup = () =>
    transact<SavedStartup | undefined>(
      "readonly",
      (store, done, then) => then(store.get(scope), (row) => done(row?.data)),
      STARTUP,
    );
  const roster = createChannelRosterPersistence(scope, {
    read: readStartup,
    mark: (previous, rosterEpoch) =>
      transact<boolean>(
        "readwrite",
        (store, done, then) =>
          then(store.get(scope), (row) => {
            const current: SavedStartup | undefined = row?.data;
            if (
              current?.rosterEpoch !== previous?.rosterEpoch ||
              JSON.stringify(current?.discovery) !==
                JSON.stringify(previous?.discovery)
            ) {
              done(false);
              return;
            }
            const { discovery: _legacy, ...remaining } = current ?? {};
            const data = { ...remaining, rosterEpoch };
            store.put({
              key: scope,
              data,
              bytes: byteSize(data),
              savedAt: row?.savedAt ?? Date.now(),
            });
            done(true);
          }),
        STARTUP,
      ),
  });
  return {
    readStartup,
    roster,
    writeStartup: (patch) =>
      transact(
        "readwrite",
        (store, done, then) =>
          then(store.get(scope), (row) => {
            const data = { ...row?.data, ...patch };
            const bytes = byteSize(data);
            if (bytes <= MAX_BYTES) {
              store.put({ key: scope, data, bytes, savedAt: Date.now() });
              prune(store, then);
            }
            done(undefined);
          }),
        STARTUP,
      ),
    readProfiles: () =>
      transact(
        "readonly",
        (store, done, then) =>
          then(store.get(profiles), (row) => done(row?.data ?? [])),
        STARTUP,
      ),
    writeProfiles: (events, optional = []) =>
      transact(
        "readwrite",
        (store, done, then) =>
          then(store.getAll(), (rows: StartupRow[]) => {
            // Rows outranking this newest mirror in `evict` keep their room.
            const others = rows.filter((row) => row.key !== profiles);
            const room =
              MAX_BYTES -
              others.reduce(
                (sum, row) => (mirror(row) ? sum : sum + row.bytes),
                0,
              );
            let bytes = byteSize(events);
            const kept: unknown[] = [];
            for (const event of [...optional].reverse()) {
              // Its bytes, plus a comma once the list holds any.
              const size = byteSize(event) + (bytes > 2 ? 1 : 0);
              if (bytes + size > room) continue;
              bytes += size;
              kept.push(event);
            }
            if (bytes <= MAX_BYTES) {
              const row = { key: profiles, bytes, savedAt: Date.now() };
              store.put({ ...row, data: [...events, ...kept.reverse()] });
              evict(store, [...others, row]);
            }
            done(undefined);
          }),
        STARTUP,
      ),
    read: () =>
      transact("readonly", (store, done, then) =>
        then(store.getAll(historyKeys()), (rows: Record[]) =>
          done(
            rows
              .filter(
                (row) =>
                  row.scope === scope && Date.now() - row.savedAt < MAX_AGE,
              )
              .sort((a, b) => b.savedAt - a.savedAt)
              .slice(0, MAX_HEADS),
          ),
        ),
      ),
    write: (head) =>
      transact("readwrite", (store, done, then) => {
        const bytes = byteSize(head);
        if (bytes > MAX_BYTES) {
          done(undefined);
          return;
        }
        const row: Record = {
          ...head,
          scope,
          key: `${scope}:${head.channelId}`,
          bytes,
        };
        store.put(row);
        putHeadMeta(store, row);
        const size = store.count();
        const pruneHeads = (rows: HeadMeta[]) => {
          // Global disk budget across identities; scope is still required for every read.
          let total = 0,
            count = 0;
          for (const entry of rows.sort((a, b) => b.savedAt - a.savedAt)) {
            total += entry.bytes;
            count++;
            if (
              total > MAX_BYTES ||
              count > MAX_HEADS ||
              Date.now() - entry.savedAt >= MAX_AGE
            )
              deleteHead(store, entry.key);
          }
          done(undefined);
        };
        const metadata = metadataKeys();
        then(store.getAll(metadata), (rows: { head: HeadMeta }[]) => {
          // New writes keep one metadata row per head. An older writer drops
          // all metadata, and an older point delete can leave an extra row.
          if (size.result === 2 * rows.length) {
            pruneHeads(rows.map((row) => row.head));
            return;
          }
          then(store.getAll(historyKeys()), (heads: Record[]) => {
            store.delete(metadata);
            for (const head of heads) putHeadMeta(store, head);
            pruneHeads(heads);
          });
        });
      }),
    remove: (channelId) =>
      transact("readwrite", (store, done) => {
        deleteHead(store, `${scope}:${channelId}`);
        done(undefined);
      }),
    retain: (ids) =>
      transact("readwrite", (store, done, then) => {
        const allowed = new Set(ids);
        then(store.getAll(), (rows: ScopedRow[]) => {
          for (const row of rows)
            if (row.scope === scope && !allowed.has(row.channelId))
              store.delete(row.key);
          done(undefined);
        });
      }),
    clear: async () => {
      try {
        await roster.clear(() =>
          transact(
            "readwrite",
            (store, done) => {
              store.delete(scope);
              store.delete(profiles);
              done(undefined);
            },
            STARTUP,
          ),
        );
      } finally {
        await transact("readwrite", (store, done, then) =>
          // Include metadata left by a point delete on an older build.
          then(store.getAll(), (rows: ScopedRow[]) => {
            for (const row of rows)
              if (row.scope === scope) store.delete(row.key);
            done(undefined);
          }),
        );
      }
    },
    usage: async () => {
      type Sized = { bytes: number } | undefined;
      const startup = await transact<number>(
        "readonly",
        (store, done, then) =>
          then(store.get(scope), (saved: Sized) =>
            then(store.get(profiles), (mirror: Sized) =>
              done((saved?.bytes ?? 0) + (mirror?.bytes ?? 0)),
            ),
          ),
        STARTUP,
      );
      // Metadata rows carry each head's size without loading its events.
      const heads = await transact<number>("readonly", (store, done, then) =>
        then(
          store.getAll(metadataKeys()),
          (rows: { scope: string; head: HeadMeta }[]) =>
            done(
              rows.reduce(
                (total, row) =>
                  row.scope === scope ? total + row.head.bytes : total,
                0,
              ),
            ),
        ),
      );
      return startup + heads + (await roster.usage());
    },
    close() {
      roster.close();
      database.close();
    },
  };
}
