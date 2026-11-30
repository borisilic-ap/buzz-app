import { useCallback, useEffect, useSyncExternalStore } from "react";
import type { ChannelQueries, OfficialChannels } from "../relay/contracts";

const none: OfficialChannels = Object.freeze({
  status: "unknown",
  channels: Object.freeze([]),
});
const noSubscribe = () => () => {};

/** The community's official channels, read again each time `active` turns
 * on. A failed read leaves the last set, marked `stale`, for `retry`. */
export function useOfficialChannels(
  channels: Pick<
    ChannelQueries,
    "readOfficial" | "officialChannels" | "subscribeOfficial"
  >,
  active: boolean,
) {
  const { readOfficial, subscribeOfficial } = channels;
  const official = useSyncExternalStore(
    active && subscribeOfficial ? subscribeOfficial : noSubscribe,
    () => (active ? (channels.officialChannels?.() ?? none) : none),
  );
  const read = useCallback(
    (signal?: AbortSignal) => {
      readOfficial?.({ signal }).catch(() => {});
    },
    [readOfficial],
  );
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    read(controller.signal);
    return () => controller.abort();
  }, [active, read]);
  return { ...official, retry: () => read() };
}
