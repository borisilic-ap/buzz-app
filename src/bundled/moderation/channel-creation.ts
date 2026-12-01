// Who may create shared channels in a community, from its public NIP-11
// document. Shapes the UI only: the relay refuses a shared channel from
// anyone the policy leaves out, so a stale answer can never grant creation.
import { useEffect, useSyncExternalStore } from "react";
import { communityRequest } from "../../features/communities/api";
import { readPublicRelayInfo } from "../../features/communities/community-icon";
import { maintainsCommunity } from "../../features/communities/roster";
import type { CommunityMembership } from "./membership";

export type ChannelCreation = "members" | "maintainers";

const TTL = 5 * 60_000;
type Entry = { value?: ChannelCreation; at?: number; read?: Promise<void> };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

export function channelCreationFromInfo(info: unknown): ChannelCreation {
  return (info as { channel_creation?: unknown } | null)?.channel_creation ===
    "maintainers"
    ? "maintainers"
    : "members";
}

/** Reads the policy unless a recent answer is held; a failed read keeps the last one. */
export function loadChannelCreation(community: string, fresh = false) {
  const entry = entries.get(community) ?? {};
  entries.set(community, entry);
  if (entry.read) return entry.read;
  if (!fresh && entry.at !== undefined && Date.now() - entry.at < TTL)
    return Promise.resolve();
  entry.read = readPublicRelayInfo(community, AbortSignal.timeout(12_000), {
    fresh,
  })
    .then(
      (info) => {
        entry.value = channelCreationFromInfo(info);
        entry.at = Date.now();
      },
      () => {},
    )
    .finally(() => {
      delete entry.read;
      notify();
    });
  return entry.read;
}

export function channelCreation(community: string | undefined) {
  return community ? entries.get(community)?.value : undefined;
}

/** Sends the owner/admin kind 9037 change, then re-reads what the relay serves. */
export async function saveChannelCreation(
  community: string,
  value: ChannelCreation,
) {
  const receipt = await communityRequest<{
    accepted?: boolean;
    message?: string;
  }>(community, "settings", { channel_creation: value });
  if (!receipt.accepted)
    throw new Error(receipt.message || "The relay did not accept the change");
  await loadChannelCreation(community, true);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The community's policy; `undefined` until its first read settles. */
export function useChannelCreation(community: string | undefined) {
  useEffect(() => {
    if (community) void loadChannelCreation(community);
  }, [community]);
  return useSyncExternalStore(subscribe, () => channelCreation(community));
}

/**
 * Whether the viewer may create shared channels, or why not. Unknown policy
 * or roster leaves creation offered: the relay still decides.
 */
export function useSharedChannelCreation(
  community: string | undefined,
  membership: CommunityMembership | undefined,
): { allowed: boolean; reason?: string } {
  const policy = useChannelCreation(community);
  const self = useSyncExternalStore(
    membership?.subscribe ?? subscribe,
    () => membership?.snapshot().self,
  );
  const ready = useSyncExternalStore(
    membership?.subscribe ?? subscribe,
    () => membership?.snapshot().status === "ready",
  );
  useEffect(() => membership?.ensure(), [membership]);
  if (policy !== "maintainers" || !ready || maintainsCommunity(self))
    return { allowed: true };
  return {
    allowed: false,
    reason:
      "Only community maintainers, admins and the owner can create channels here. You can still start a DM or a chat.",
  };
}
