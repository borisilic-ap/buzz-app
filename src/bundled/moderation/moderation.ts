// Community moderation from the message menu. The roster only shapes the menu;
// the relay authorizes every removal and timeout.
import { communityRequest } from "../../features/communities/api";
import { MODERATOR, type Member } from "./api";

const rank = (member: Member | undefined) => {
  if (member?.role === "owner") return 3;
  if (member?.role === "admin") return 2;
  return member?.grants.includes(MODERATOR) ? 1 : 0;
};

/** Whether `actor` may remove `target`'s messages and time them out: a
 * moderator, admin or owner acting on someone of lower standing. A target
 * missing from the roster, such as someone who already left, is a member. */
export const mayModerate = (
  actor: Member | undefined,
  target: Member | undefined,
) => rank(actor) > 0 && rank(actor) > rank(target);

export type ModerationChange =
  | { action: "remove"; channel: string; event: string; reason?: string }
  | { action: "timeout"; pubkey: string; until: number; reason?: string }
  | { action: "untimeout"; pubkey: string };

export async function moderate(community: string, change: ModerationChange) {
  const receipt = await communityRequest<{
    accepted?: boolean;
    message?: string;
  }>(community, "moderation", change);
  if (!receipt.accepted)
    throw new Error(receipt.message || "The relay did not accept the change");
}
