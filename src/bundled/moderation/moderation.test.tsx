// @vitest-environment jsdom
import { Context } from "@deepseek-ai/cordis";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationService } from "../../features/conversation/service";
import type { CommunityReader } from "../../features/communities/service";
import { provideNavigation } from "../../features/navigation/service";
import type { ChannelMessage } from "../../features/relay/contracts";
import type { RelayData } from "../../features/relay/service";
import type { RelaySession } from "../../features/relay/session";
import { flush } from "../../features/relay/testing";
import type { RelayStaffBackend } from "../../features/relay-staff/contract";
import { SettingsCardsService } from "../../features/settings/service";
import { createAdminAccess } from "../admin-access";
import { apply, inject } from "./index";
import manifest from "./manifest.json";

const request = vi.hoisted(() => vi.fn());
vi.mock("../../features/communities/api", () => ({
  communityRequest: request,
}));

const relayKey = "f".repeat(64);
const viewer = "a".repeat(64);
const member = "b".repeat(64);
const admin = "c".repeat(64);
const moderator = "d".repeat(64);
const channel = "0b9c8f7e-1d2a-4b3c-9e8f-7a6b5c4d3e2f";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  request.mockReset();
});

async function setup(
  role: "owner" | "admin" | "member",
  grants: readonly string[] = [],
) {
  const session = {
    relayAuthor: relayKey,
    subscribeLive: () => () => {},
    read: async () => [
      {
        id: "e".repeat(64),
        kind: 13534,
        pubkey: relayKey,
        created_at: 1,
        content: "",
        sig: "",
        tags: [
          ["member", viewer, role],
          ["member", member, "member"],
          ["member", admin, "admin"],
          ["member", moderator, "member"],
          ["grant", moderator, "moderator"],
          ...grants.map((grant) => ["grant", viewer, grant]),
        ],
      },
    ],
  } as unknown as RelaySession;
  const data = {
    snapshot: () => ({
      status: "ready",
      generation: 1,
      scope: `https://primary.example:${viewer}`,
      viewer,
      session,
    }),
    subscribe: () => () => {},
  } as unknown as RelayData;
  const root = new Context();
  provideNavigation(root);
  root.provide("pluginStatus", {
    isActive: () => true,
    subscribe: () => () => {},
  });
  root.provide("relay", data);
  const access = createAdminAccess(
    data,
    {
      snapshot: () => ({
        status: "ready",
        selected: "https://primary.example",
        viewer,
      }),
      subscribe: () => () => {},
    } as unknown as CommunityReader,
    { available: false } as RelayStaffBackend,
  );
  root.provide("adminAccess", access);
  new SettingsCardsService(root);
  const conversation = new ConversationService(root);
  const fiber = root
    .extend({ pluginOwner: { id: manifest.id, revision: "one" } })
    .plugin({ name: manifest.id, inject, apply });
  await fiber.await();
  await flush();
  cleanups.push(async () => {
    await fiber.dispose();
    await root.fiber.dispose();
    access.dispose();
  });
  await waitFor(() =>
    expect(access.membership.snapshot().status).toBe("ready"),
  );
  const row = (authorId: string) =>
    ({
      id: authorId.replace(/./g, "9"),
      channelId: channel,
      authorId,
      delivery: "seen",
    }) as unknown as ChannelMessage;
  const offered = (authorId: string) =>
    conversation.actions
      .snapshot()
      .filter((action) => action.matches(row(authorId), session))
      .map((action) => action.title);
  return { conversation, session, row, offered };
}

const description = (control: HTMLElement) =>
  (control.getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .trim();

it("offers removal and timeouts only over people of lower standing", async () => {
  const asMember = await setup("member");
  expect(asMember.offered(admin)).toEqual([]);
  expect(asMember.offered(member)).toEqual([]);

  const asMaintainer = await setup("member", ["maintainer"]);
  expect(asMaintainer.offered(member)).toEqual([]);

  const asModerator = await setup("member", ["moderator"]);
  expect(asModerator.offered(member)).toEqual([
    "Remove message",
    "Time out member",
  ]);
  expect(asModerator.offered(moderator)).toEqual([]);
  expect(asModerator.offered(admin)).toEqual([]);

  const asAdmin = await setup("admin");
  expect(asAdmin.offered(member)).toEqual([
    "Remove message",
    "Time out member",
  ]);
  expect(asAdmin.offered(moderator)).toEqual([
    "Remove message",
    "Time out member",
  ]);
  expect(asAdmin.offered(admin)).toEqual([]);
  expect(asAdmin.offered(viewer)).toEqual([]);
});

it("removes a message and times out its author through the community", async () => {
  const h = await setup("owner");
  request.mockResolvedValue({ accepted: true });
  const open = (title: string) => {
    const action = h.conversation.actions
      .snapshot()
      .find((item) => item.title === title);
    if (!action) throw new Error(`${title} is not registered`);
    const close = vi.fn();
    const Component = action.component;
    const view = render(
      <Component
        message={h.row(member)}
        session={h.session}
        close={close}
        canOpen={() => false}
        open={() => false}
      />,
    );
    return { close, view };
  };

  const removal = open("Remove message");
  const publicReason = screen.getByRole("textbox", { name: /Public reason/ });
  expect(description(publicReason)).toBe(
    "Anyone who can read this channel can see this reason.",
  );
  fireEvent.change(publicReason, { target: { value: "spam" } });
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(removal.close).toHaveBeenCalled());
  expect(request).toHaveBeenLastCalledWith(
    "https://primary.example",
    "moderation",
    {
      action: "remove",
      channel,
      event: h.row(member).id,
      reason: "spam",
    },
  );
  removal.view.unmount();

  request.mockResolvedValueOnce({
    accepted: false,
    message: "restricted: moderator access required",
  });
  const timeout = open("Time out member");
  expect(description(screen.getByRole("textbox", { name: /Reason/ }))).toBe(
    "The timeout notice includes this reason.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Time out" }));
  expect(
    await screen.findByText("You can no longer moderate this person."),
  ).toBeTruthy();
  expect(timeout.close).not.toHaveBeenCalled();
  const before = Math.floor(Date.now() / 1000);
  fireEvent.click(screen.getByRole("button", { name: "Time out" }));
  await waitFor(() => expect(timeout.close).toHaveBeenCalled());
  const [, , body] = request.mock.lastCall ?? [];
  expect(body).toMatchObject({ action: "timeout", pubkey: member });
  expect(body.until - before).toBeGreaterThanOrEqual(3600);
  expect(body.until - before).toBeLessThan(3610);
});
