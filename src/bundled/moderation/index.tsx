import type { PluginModule } from "../../plugins/api";
import type { ChannelMessage } from "../../features/relay/contracts";
import type { RelaySession } from "../../features/relay/session";
import { communityFromScope } from "../../features/relay/gifs";
import { TimerIcon, TrashIcon } from "../../shared/design-system/icons";
import { CommunityAdmin } from "./CommunityAdmin";
import { canManageMembership } from "./membership";
import { ModerateDialog } from "./ModerateDialog";
import { mayModerate } from "./moderation";

export const inject = [
  "relay",
  "settingsCards",
  "adminAccess",
  "navigation",
  "conversation",
];
export const apply: PluginModule["apply"] = (ctx) => {
  const relay = ctx.relay;
  const membership = ctx.adminAccess.membership;
  ctx.effect(() => membership.ensure());
  /** The community `session` belongs to, when its roster lets the viewer
   * moderate this message's author there. */
  const moderatedIn = (message: ChannelMessage, session: RelaySession) => {
    const connection = relay.snapshot();
    const state = membership.snapshot();
    if (
      connection.status !== "ready" ||
      connection.session !== session ||
      !connection.scope ||
      state.status !== "ready" ||
      !state.members ||
      message.authorId === connection.viewer ||
      (message.delivery && !["accepted", "seen"].includes(message.delivery))
    )
      return undefined;
    const member = (pubkey: string | undefined) =>
      state.members?.find((item) => item.pubkey === pubkey);
    return mayModerate(member(connection.viewer), member(message.authorId))
      ? (communityFromScope(connection.scope) ?? undefined)
      : undefined;
  };
  for (const [mode, title, Icon] of [
    ["remove", "Remove message", TrashIcon],
    ["timeout", "Time out member", TimerIcon],
  ] as const)
    ctx.conversation.registerMessageAction({
      id: `moderation-${mode}`,
      title,
      icon: () => <Icon size={16} aria-hidden="true" />,
      matches: (message, session) => !!moderatedIn(message, session),
      component: ({ message, session, close }) => {
        const community = moderatedIn(message, session);
        if (!community) {
          close();
          return null;
        }
        return (
          <ModerateDialog
            mode={mode}
            community={community}
            message={message}
            close={close}
          />
        );
      },
    });
  // Registered in every build. The card hides unsupported member changes
  // itself, so a Settings section, history entry or in-app locator naming it
  // still opens the roster and invite controls in native builds.
  ctx.settingsCards.register({
    id: "membership",
    title: "Membership",
    section: "administration",
    visibility: {
      snapshot: () => {
        const connection = relay.snapshot();
        const state = membership.snapshot();
        if (canManageMembership(state)) return true;
        if (
          connection.status === "error" ||
          connection.status === "disconnected" ||
          state.error
        )
          return "error";
        if (
          state.status === "idle" ||
          state.status === "loading" ||
          state.refreshing
        )
          return "pending";
        return false;
      },
      subscribe: membership.subscribe,
      ensure: membership.ensure,
    },
    component: ({ active, community, navigation }) => (
      <CommunityAdmin
        relay={relay}
        membership={membership}
        {...(community ? { communityName: community.name } : {})}
        active={active}
        selectedMethod={
          navigation?.target.kind === "settings" &&
          navigation.target.route?.version === 1 &&
          (navigation.target.route.params === "invite" ||
            navigation.target.route.params === "links" ||
            navigation.target.route.params === "direct")
            ? navigation.target.route.params
            : "members"
        }
        onMethodChange={(method) => {
          if (!active() || navigation?.signal.aborted) return;
          if (navigation?.target.kind !== "settings") return;
          void ctx.navigation.open(
            { ...navigation.target, route: { version: 1, params: method } },
            { focus: "preserve" },
          );
        }}
      />
    ),
  });
};
