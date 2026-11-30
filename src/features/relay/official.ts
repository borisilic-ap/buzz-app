import type { RelayEvent } from "./events.ts";

/** NIP-32 namespace of relay-published community designations. */
export const COMMUNITY_LABEL_NAMESPACE = "buzz.community";
/** Relay-signed metadata designating the channel official: both the
 * namespace and the namespaced label, never a bare or foreign `l`. */
export function officialMetadata(event: RelayEvent) {
  return (
    event.tags.some(
      (tag) =>
        tag.length === 2 &&
        tag[0] === "L" &&
        tag[1] === COMMUNITY_LABEL_NAMESPACE,
    ) &&
    event.tags.some(
      (tag) =>
        tag.length === 3 &&
        tag[0] === "l" &&
        tag[1] === "official" &&
        tag[2] === COMMUNITY_LABEL_NAMESPACE,
    )
  );
}
