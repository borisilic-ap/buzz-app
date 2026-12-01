import { useSyncExternalStore } from "react";
import type { DeviceSetting } from "../../shared/device-settings";

export type DetailsDisplay = "collapsed" | "open";
const preferenceKey = "buzz-details-display.v1";
const changedEvent = "buzz-details-display-changed";
let unsavedPreference: DetailsDisplay | undefined;

/** Device-local display of details messages: their brief with Show more, the
 * default, or the whole message open in the chat. */
export function detailsDisplayPreference(): DetailsDisplay {
  if (unsavedPreference !== undefined) return unsavedPreference;
  try {
    return localStorage.getItem(preferenceKey) === "open"
      ? "open"
      : "collapsed";
  } catch {
    return "collapsed";
  }
}
function subscribe(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key !== preferenceKey && event.key !== null) return;
    unsavedPreference = undefined;
    listener();
  };
  window.addEventListener(changedEvent, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(changedEvent, listener);
    window.removeEventListener("storage", storage);
  };
}
export function useDetailsDisplayPreference() {
  const display = useSyncExternalStore(subscribe, detailsDisplayPreference);
  // Saving the same active choice changes recovery state, not its behavior.
  const unsaved = useSyncExternalStore(
    subscribe,
    () => unsavedPreference !== undefined,
  );
  return { display, unsaved };
}
export function setDetailsDisplayPreference(value: DetailsDisplay): void {
  unsavedPreference = value;
  try {
    localStorage.setItem(preferenceKey, value);
    unsavedPreference = undefined;
  } catch {
    // Retain the active choice and its recovery state across settings remounts.
  }
  window.dispatchEvent(new Event(changedEvent));
}

/** How details messages show, as a device setting. */
export const detailsDisplaySetting: DeviceSetting = {
  key: "conversations.details_messages",
  description:
    "Show longer agent messages collapsed to their opening summary with Show more, or open in full.",
  schema: { type: "string", enum: ["collapsed", "open"] },
  read: () => ({
    value: detailsDisplayPreference(),
    unsaved:
      unsavedPreference === undefined
        ? null
        : "This choice is active, but could not be saved on this device.",
  }),
  write: (value) => setDetailsDisplayPreference(value as DetailsDisplay),
};
