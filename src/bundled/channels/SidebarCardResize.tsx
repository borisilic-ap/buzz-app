import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { readView, subscribeView, writeView } from "../../shared/view-state";
import { EducationHint } from "../../shared/design-system/ui/EducationHint";
import { Button } from "../../shared/design-system/ui/Button";
import { needsYou } from "./conversation-rows";
import styles from "./Channels.module.css";
import { sidebarTourKey, stayMessyKey, useSeen } from "./seen-context";
import { tidyShow } from "./tidy-show";

const never = () => () => {};

/** Conversations each card shows. The earlier pixel heights, saved under
 * "sidebar:card-heights", are no longer read: those cards show the default. */
const sizesKey = "sidebar:card-sizes";
/** Conversations a card shows until its grip is dragged, and after full is
 * toggled off. */
const DEFAULT_SIZE = 7;
/** The saved size of a card opened full. */
const ALL = Number.MAX_SAFE_INTEGER;
/** The grip's tip shows until the person dismisses it. */
const gripTipKey = "buzz.channels/sidebar-grip-tip";

function savedSizes(scope: string): Record<string, number> {
  const saved = readView<unknown>(scope, sizesKey, {});
  return saved && typeof saved === "object" && !Array.isArray(saved)
    ? Object.fromEntries(
        Object.entries(saved).filter(
          (entry): entry is [string, number] =>
            Number.isInteger(entry[1]) && entry[1] > 0,
        ),
      )
    : {};
}

/**
 * A card's size, remembered on this device: how many conversations it shows,
 * the same in a list or as icons, or full. Only the grip sets it. Toggling
 * opens a card full, and closes a full card back to the default.
 *
 * A card never sized shows everything, like the earlier sidebar, until the
 * tour's "Tidy it up" trims it to the default. "Stay messy" keeps it full.
 * Solo was already trimmed before, so it keeps the default either way.
 */
export function useSidebarCardSize(scope: string, card: string) {
  const seen = useSeen();
  const saved = useSyncExternalStore(
    (change) => subscribeView(scope, change),
    () => savedSizes(scope)[card],
  );
  const untidy = useSyncExternalStore(
    seen?.subscribe ?? never,
    () =>
      seen?.has(sidebarTourKey) === false || seen?.has(stayMessyKey) === true,
  );
  const key = `${scope}/${card}`;
  const held = useSyncExternalStore(tidyShow.subscribe, () =>
    tidyShow.held(key),
  );
  // Full only because the tour is unanswered (or its show hasn't come here).
  const provisional =
    saved === undefined && (untidy || held) && card !== "solo";
  const size = provisional ? ALL : saved;
  const resize = (next: number | undefined) => {
    const { [card]: _, ...rest } = savedSizes(scope);
    writeView(
      scope,
      sizesKey,
      next === undefined ? rest : { ...rest, [card]: next },
    );
  };
  // Closing full lands on the default explicitly, so it holds while untidy.
  const toggle = () => resize(size === ALL ? DEFAULT_SIZE : ALL);
  return [size, resize, toggle, provisional ? key : undefined] as const;
}

/**
 * A card's conversations and the grip on its bottom edge. A list shows exactly
 * the card's size; tiles that wrap show it rounded up to fill their last row,
 * without saving that. Full shows every one. The drag follows the pointer
 * exactly, then settles onto the nearest whole row (of rows or tiles) on
 * release and saves how many show; the bottom stop is full. Double-click or
 * Enter opens full, and closes full back to the default. Conversations are the
 * descendants marked `data-card-row`.
 */
export function SidebarCardResize({
  label,
  size,
  onResize,
  onToggle,
  tidyKey,
  children,
}: {
  label: string;
  /** Conversations to show, ALL for full, or undefined for the default. */
  size: number | undefined;
  /** How many the grip settled on, ALL at its bottom stop. */
  onResize(size: number): void;
  /** Open full, or close full back to the default. */
  onToggle(): void;
  /** Set while the card is full only until the tour's tidy: it may trim. */
  tidyKey?: string | undefined;
  children: ReactNode;
}) {
  const list = useRef<HTMLDivElement>(null);
  const handle = useRef<HTMLHRElement>(null);
  const stop = useRef<() => void>(undefined);
  useEffect(() => () => stop.current?.(), []);
  const [count, setCount] = useState(0);
  useEffect(() => {
    const rows = list.current;
    if (!tidyKey || !rows || count <= DEFAULT_SIZE) return;
    return tidyShow.register(tidyKey, rows, count - DEFAULT_SIZE);
  }, [tidyKey, count]);
  // Rows the card shows now, for assistive technology.
  const [shown, setShown] = useState(0);
  // Conversations past the edge that wait on you, and the lowest one's row.
  const [waiting, setWaiting] = useState<Waiting>(none);
  const apply = useCallback(
    (rows: HTMLElement, size: number | undefined, glide = false) => {
      setShown(clip(rows, size, glide));
      const next = waitingPastEdge(rows);
      setWaiting((previous) =>
        previous.count === next.count && previous.lowest === next.lowest
          ? previous
          : next,
      );
    },
    [],
  );
  const saved = useRef(size);
  const seen = useSeen();
  // Apply the saved size before paint, and again whenever rows come, go,
  // re-wrap or first get a size (a card opened after starting closed). Only
  // the grip saves a size; settling never does.
  useLayoutEffect(() => {
    // A new size (not a first render) glides, such as the tour's trim.
    const glide = saved.current !== size;
    saved.current = size;
    if (list.current && !stop.current) apply(list.current, size, glide);
  }, [size, apply]);
  useEffect(() => {
    const rows = list.current;
    if (!rows) return;
    const update = () => {
      setCount(rows.querySelectorAll("[data-card-row]").length);
      if (!stop.current) apply(rows, saved.current);
    };
    update();
    // Observers settle at most once a frame: resizing the sidebar reports a
    // size every frame, and re-wrapping icon tiles reports again.
    let frame: number | undefined;
    let pending = false;
    const schedule = () => {
      if (pending) return;
      pending = true;
      frame = requestAnimationFrame(() => {
        pending = false;
        update();
      });
    };
    // A row, or a row's needs-you marker, arriving or leaving.
    const matters = (node: Node) =>
      node instanceof Element &&
      (node.matches(watched) || !!node.querySelector(watched));
    // Only rows coming or going, a row starting or stopping needing you, or
    // another conversation opening change what the card shows; other badges
    // don't.
    const added = new MutationObserver((records) => {
      if (
        records.some(
          (record) =>
            record.type === "attributes" ||
            [...record.addedNodes, ...record.removedNodes].some(matters),
        )
      )
        schedule();
    });
    added.observe(rows, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-channel-needs-you", "aria-current"],
    });
    const sized =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(schedule);
    sized?.observe(rows);
    return () => {
      if (pending && frame !== undefined) cancelAnimationFrame(frame);
      added.disconnect();
      sized?.disconnect();
    };
  }, [apply]);

  return (
    <>
      <div className={styles.cardBody} data-card-body="">
        <div ref={list} className={styles.cardRows} data-card-rows="">
          {children}
        </div>
        {waiting.count > 0 && (
          <div className={styles.cardWaiting} data-card-waiting="">
            <Button
              variant="prominent"
              size="xs"
              shape="capsule"
              type="button"
              aria-label={`Show ${waiting.count} unread ${waiting.count === 1 ? "conversation" : "conversations"} below in ${label}`}
              onClick={(event) => {
                const rows = list.current;
                if (!rows) return;
                // Open just far enough to show the lowest one.
                const next = waiting.lowest + 1;
                onResize(
                  next >= rows.querySelectorAll("[data-card-row]").length
                    ? ALL
                    : next,
                );
                // From the keyboard, keep focus on the card as the badge goes.
                if (event.detail === 0) handle.current?.focus();
              }}
            >
              {waiting.count} unread
            </Button>
          </div>
        )}
      </div>
      {/* Only a card with more than one row has anything to hide. */}
      {count > 1 && (
        <EducationHint
          seen={seen}
          seenKey={gripTipKey}
          content={
            size === ALL
              ? "Drag to resize · Double-click to collapse"
              : "Drag to resize · Double-click to expand"
          }
        >
          <hr
            ref={handle}
            className={styles.cardResize}
            aria-label={`Resize ${label}`}
            aria-orientation="horizontal"
            aria-valuemin={1}
            aria-valuemax={count}
            aria-valuenow={shown}
            aria-valuetext={`${shown} of ${count} conversations`}
            // Rows past the edge keep the handle showing, so the card reads
            // as having more.
            data-more={shown < count ? "" : undefined}
            aria-keyshortcuts="Enter"
            tabIndex={0}
            onDoubleClick={onToggle}
            onKeyDown={(event) => {
              const rows = list.current;
              if (!rows || event.altKey || event.ctrlKey || event.metaKey)
                return;
              if (event.key === "Enter") {
                event.preventDefault();
                return onToggle();
              }
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              event.preventDefault();
              // Step one whole row from where the shown rows end now, not counting
              // a pinned one.
              const pinned = unpin(rows);
              const ends = stops(rows);
              const [first, last] = [ends[0], ends.at(-1)];
              if (first === undefined || last === undefined) return;
              const current = pinned
                ? (ends[shown - 1] ?? rows.offsetHeight)
                : rows.offsetHeight;
              const target = through(
                ends,
                event.key === "ArrowUp"
                  ? (ends.filter((end) => end < current - 1).at(-1) ?? first)
                  : (ends.find((end) => end > current + 1) ?? last),
              );
              if (target === size) apply(rows, size);
              else onResize(target);
            }}
            onPointerDown={(event) => {
              const rows = list.current;
              if (event.button !== 0 || stop.current || !rows) return;
              event.preventDefault();
              const { pointerId, clientY: startY } = event;
              // The drag moves the edge of the shown rows; a pinned row goes back
              // to its place until the card settles.
              const pinned = unpin(rows);
              const ends = stops(rows);
              const start = pinned
                ? (ends[shown - 1] ?? rows.offsetHeight)
                : rows.offsetHeight;
              const [min = 0] = ends;
              const max = ends.at(-1) ?? start;
              // Rows sliding under the pointer must not take hover mid-drag. The
              // grip stays hit-testable, so a double-click still lands on it.
              const surface = rows.closest("nav") ?? rows;
              const grip = event.currentTarget;
              const startScroll = surface.scrollTop;
              // Blank space the list already holds at its end from an earlier
              // drag; shrinking adds to it, so the nav above never slides down.
              keepHoldEnd(surface);
              const held = holdEnd(surface);
              let pointerY = startY;
              // How far the list has auto-scrolled under the pointer.
              let carried = 0;
              let next = start;
              let frame: number | undefined;
              // Near or past the list's bottom edge, the edge keeps moving and
              // the list scrolls with it, faster the further in, so the grip
              // stays under the pointer; near the top, the same upward. The
              // pace eases in and out instead of jumping, and moves the edge
              // and the scroll by the same whole device pixels, so the rows
              // glide rather than shudder.
              let velocity = 0;
              let last: number | undefined;
              let exact = 0;
              const tick = (now: number) => {
                frame = undefined;
                const elapsed = Math.min(0.05, (now - (last ?? now)) / 1000);
                last = now;
                const wanted = edgeSpeed(surface, pointerY);
                velocity +=
                  (wanted - velocity) * (1 - Math.exp(-elapsed / ease));
                const room =
                  velocity > 0
                    ? next < max
                    : velocity < 0 && next > min && startScroll + carried > 0;
                const moving = room && Math.abs(velocity) > settleSpeed;
                if (moving) {
                  exact += velocity * elapsed;
                  const pixel = window.devicePixelRatio || 1;
                  carried = Math.round(exact * pixel) / pixel;
                } else velocity = 0;
                next = Math.min(
                  max,
                  Math.max(min, start + pointerY - startY + carried),
                );
                rows.style.maxHeight = `${next}px`;
                setHoldEnd(surface, held + Math.max(0, start - next));
                if (!moving && wanted === 0) {
                  last = undefined;
                  return;
                }
                surface.scrollTop = startScroll + carried;
                frame = requestAnimationFrame(tick);
              };
              // Preview on the element; the saved size changes on release.
              const move = (event: PointerEvent) => {
                if (event.pointerId !== pointerId) return;
                event.preventDefault();
                pointerY = event.clientY;
                frame ??= requestAnimationFrame(tick);
              };
              const finish = (event: Event) => {
                if ("pointerId" in event && event.pointerId !== pointerId)
                  return;
                // Released, the list glides onto the nearest whole row. Dragged
                // to the bottom, it keeps showing every row as new ones arrive.
                // A click without a drag (half of a double-click) changes nothing.
                const settles = event.type === "pointerup" && next !== start;
                const ends = stops(rows);
                const end = settles ? nearest(ends, next) : start;
                // Hold room for the glide too, so settling upward doesn't slide
                // the nav down either.
                setHoldEnd(
                  surface,
                  held + Math.max(0, start - Math.min(next, end)),
                );
                stop.current?.();
                if (!settles) return apply(rows, size);
                const target = through(ends, end);
                if (target === size) apply(rows, size);
                else onResize(target);
              };
              stop.current = () => {
                stop.current = undefined;
                if (frame !== undefined) cancelAnimationFrame(frame);
                releaseHoldEnd(surface);
                window.removeEventListener("pointermove", move);
                window.removeEventListener("pointerup", finish);
                window.removeEventListener("pointercancel", finish);
                window.removeEventListener("blur", finish);
                handle.current?.removeAttribute("data-resizing");
                rows.removeAttribute("data-resizing");
                document.documentElement.style.removeProperty("cursor");
                document.body.style.removeProperty("user-select");
                surface.style.removeProperty("pointer-events");
                grip.style.removeProperty("pointer-events");
              };
              window.addEventListener("pointermove", move);
              window.addEventListener("pointerup", finish);
              window.addEventListener("pointercancel", finish);
              window.addEventListener("blur", finish);
              event.currentTarget.setAttribute("data-resizing", "");
              rows.setAttribute("data-resizing", "");
              rows.style.maxHeight = `${start}px`;
              document.documentElement.style.cursor = "grabbing";
              document.body.style.userSelect = "none";
              surface.style.pointerEvents = "none";
              grip.style.pointerEvents = "auto";
            }}
          />
        </EducationHint>
      )}
    </>
  );
}

/**
 * Clip the list to a saved size: the default when unset, none when full. Tiles
 * round up to fill their last row. Rows past the clip are inert, so focus and
 * the keyboard skip what the card hides. Returns how many rows show.
 */
function clip(
  list: HTMLElement,
  size: number | undefined,
  glide = false,
): number {
  unpin(list);
  const ends = stops(list);
  const total = ends.length;
  const wanted = Math.min(size ?? DEFAULT_SIZE, total);
  // A hidden card has no layout, so every stop is zero: show the count as it
  // is until the card is shown and can be measured.
  const laidOut = (ends.at(-1) ?? 0) > 0;
  const shown =
    laidOut && wanted > 0
      ? Math.min(through(ends, ends[wanted - 1] ?? 0), total)
      : wanted;
  const clipped = shown < total;
  const end = ends[shown - 1] ?? 0;
  const rows = [...list.querySelectorAll<HTMLElement>("[data-card-row]")];
  // The open conversation never hides past the edge: it shows as one more row
  // (or tile line) under the last one, until another is opened.
  const open = rows.findIndex((row) =>
    row.querySelector('[aria-current="page"]'),
  );
  const pinned = clipped && laidOut && open >= shown ? rows[open] : undefined;
  let room = 0;
  if (pinned) {
    const top = list.getBoundingClientRect().top - list.scrollTop;
    room = (ends[open] ?? 0) - (pinned.getBoundingClientRect().top - top);
    // Writes only what changed: style and attribute writes wake the unread cue.
    const at = `${end}px`;
    if (pinned.style.getPropertyValue("--card-pin-top") !== at)
      pinned.style.setProperty("--card-pin-top", at);
    pinned.setAttribute("data-card-pinned", "");
  }
  // An unclipped list has no height to transition from: start the glide at
  // its full height.
  if (glide && clipped && laidOut && !list.style.maxHeight) {
    list.style.maxHeight = `${list.scrollHeight}px`;
    void list.offsetHeight;
  }
  setMaxHeight(list, clipped && laidOut ? `${end + room}px` : "");
  rows.forEach((row, index) => {
    const hidden = index >= shown && row !== pinned;
    // Only undo inertness this clip gave: a row leaving the list keeps its own.
    // Unchanged writes are skipped, so they don't wake the unread edge cue.
    if (hidden !== row.hasAttribute("data-card-clipped")) {
      if (hidden || row.inert) row.inert = hidden;
      row.toggleAttribute("data-card-clipped", hidden);
    } else if (hidden && !row.inert) row.inert = true;
  });
  return shown;
}

/** Put a pinned row back in its place, so the list measures as it is. */
function unpin(list: HTMLElement) {
  const pinned = list.querySelector<HTMLElement>("[data-card-pinned]");
  pinned?.removeAttribute("data-card-pinned");
  return !!pinned;
}

/** The blank space a resize holds at the end of the sidebar's list. */
function holdEnd(surface: HTMLElement) {
  return parseFloat(surface.style.getPropertyValue(holdProperty)) || 0;
}

function setHoldEnd(surface: HTMLElement, height: number) {
  if (height > 0) surface.style.setProperty(holdProperty, `${height}px`);
  else surface.style.removeProperty(holdProperty);
}

const holdProperty = "--sidebar-hold-end";
const releasing = new WeakMap<HTMLElement, () => void>();

/** Stop letting go of the held space, while a drag needs it. */
function keepHoldEnd(surface: HTMLElement) {
  releasing.get(surface)?.();
}

/**
 * Let go of the held space only as it leaves view: as the list scrolls up, and
 * once the card has settled. The list never gets shorter than what shows, so
 * nothing on screen moves.
 */
function releaseHoldEnd(surface: HTMLElement) {
  keepHoldEnd(surface);
  const trim = () => {
    const hold = holdEnd(surface);
    const needed = Math.ceil(
      surface.scrollTop + surface.clientHeight - (surface.scrollHeight - hold),
    );
    setHoldEnd(surface, Math.min(hold, Math.max(0, needed)));
    if (hold === 0 || needed <= 0) done();
  };
  // Only the card's glide onto its row, not a hover fading nearby.
  const settled = (event: TransitionEvent) => {
    if (event.propertyName === "max-height") trim();
  };
  // A settle that changes nothing has no transition to wait for.
  const timer = window.setTimeout(trim, settleTime);
  const done = () => {
    window.clearTimeout(timer);
    surface.removeEventListener("scroll", trim);
    surface.removeEventListener("transitionend", settled);
    releasing.delete(surface);
  };
  surface.addEventListener("scroll", trim, { passive: true });
  surface.addEventListener("transitionend", settled);
  releasing.set(surface, done);
}

/** Longer than a card's glide onto its row. */
const settleTime = 400;

/**
 * How far to auto-scroll the list this frame for a pointer at `y`: down near
 * its bottom edge, up near its top, faster the deeper in, and fastest past it.
 */
function edgeSpeed(surface: HTMLElement, y: number) {
  const { top, bottom } = surface.getBoundingClientRect();
  const depth =
    y > bottom - edgeZone
      ? y - (bottom - edgeZone)
      : y < top + edgeZone
        ? y - (top + edgeZone)
        : 0;
  return Math.max(-2, Math.min(2, depth / edgeZone)) * edgePace;
}

/** The band inside the list's edges that auto-scrolls, its pace a band deep
 * (pixels a second), how long the pace takes to ease (seconds), and below
 * what pace it rests. */
const edgeZone = 48;
const edgePace = 400;
const ease = 0.12;
const settleSpeed = 4;

function setMaxHeight(list: HTMLElement, value: string) {
  if (list.style.maxHeight !== value) list.style.maxHeight = value;
}

const watched = "[data-card-row], [data-channel-needs-you]";

type Waiting = { count: number; lowest: number };
const none: Waiting = { count: 0, lowest: -1 };

/**
 * Conversations past the card's edge that need you, counted once each, and
 * the index of the lowest one's row.
 */
function waitingPastEdge(list: HTMLElement): Waiting {
  const seen = new Set<string>();
  let lowest = -1;
  list
    .querySelectorAll<HTMLElement>("[data-card-row]")
    .forEach((row, index) => {
      if (!row.hasAttribute("data-card-clipped")) return;
      const button = row.querySelector<HTMLElement>(
        "button[data-channel-id], button[data-solo-channel-id]",
      );
      if (!button || !needsYou(button)) return;
      seen.add(button.dataset.channelId ?? button.dataset.soloChannelId ?? "");
      lowest = index;
    });
  return seen.size ? { count: seen.size, lowest } : none;
}

/**
 * Where the list ends after each of its rows: where the next line starts, so
 * tiles sharing a line share an end.
 */
function stops(list: HTMLElement) {
  const top = list.getBoundingClientRect().top - list.scrollTop;
  const tops = [...list.querySelectorAll<HTMLElement>("[data-card-row]")].map(
    (row) => row.getBoundingClientRect().top - top,
  );
  return tops.map((own, index) => {
    const next = tops.find((other, later) => later > index && other > own + 1);
    return Math.round(next ?? list.scrollHeight);
  });
}

/** How many rows show when the list ends at `end`, ALL when every one does. */
function through(ends: readonly number[], end: number) {
  const shown = ends.filter((each) => each <= end).length;
  return shown >= ends.length ? ALL : Math.max(1, shown);
}

/** The whole-row end closest to a dragged height. */
function nearest(ends: readonly number[], height: number) {
  return ends.reduce(
    (best, end) =>
      Math.abs(end - height) < Math.abs(best - height) ? end : best,
    Number.POSITIVE_INFINITY,
  );
}
