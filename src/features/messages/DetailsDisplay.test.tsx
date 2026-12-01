// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { setDetailsDisplayPreference } from "./details-preference";
import { MessageRow } from "./MessageRow";

afterEach(() => {
  cleanup();
  localStorage.clear();
  setDetailsDisplayPreference("collapsed");
});

const row = (content: string) => (
  <MessageRow
    row={{
      id: "root",
      channelId: "channel",
      authorId: "author",
      audience: "details",
      content,
      createdAt: 1,
      mentions: [],
      participants: [],
      attachments: [],
      reactions: [],
      replyCount: 0,
    }}
    profile={{ name: "author" }}
    media={(url) => url}
    onOpenLink={() => false}
    day={false}
    retry={undefined}
  />
);

it("opens details messages whole when set to open, and folds them in place", () => {
  setDetailsDisplayPreference("open");
  render(row("Findings brief\n\nMore of the findings follow."));
  const less = screen.getByRole("button", { name: "Show less" });
  expect(less).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(less);
  const more = screen.getByRole("button", { name: "Show more" });
  expect(more).toHaveAttribute("aria-expanded", "false");
  // Out of a thread, it still expands in place rather than in a dialog.
  fireEvent.click(more);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
});

it("offers no toggle on an open details message that is only its brief", () => {
  setDetailsDisplayPreference("open");
  render(row("Only a brief."));
  expect(screen.getByText("Only a brief.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Show/ })).toBeNull();
});

it("follows the setting when it changes while the message is on screen", () => {
  render(row("Findings brief\n\nMore of the findings follow."));
  expect(screen.getByRole("button", { name: "Show more" })).toHaveAttribute(
    "aria-haspopup",
    "dialog",
  );
  act(() => setDetailsDisplayPreference("open"));
  expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
});
