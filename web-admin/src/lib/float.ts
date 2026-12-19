/**
 * Panels that float over the page (the Select menu): where one goes in the viewport, and how its geometry reaches
 * the page under the console's CSP (`style-src 'self'`: no style attribute, nothing written to an element's own
 * style from code). The numbers go into one constructable stylesheet as `#id { ... }` rules, which the policy allows;
 * nothing else is ever written into it.
 * `placeFloating` reads nothing from the page, so the tests import it as it is.
 */

/** A rectangle in viewport coordinates (`getBoundingClientRect`). */
export interface FloatBox { top: number; left: number; right: number; bottom: number; width: number; height: number }
/** Where a panel goes: fixed coordinates, its width, how tall it may grow, and the side of the anchor it opens to. */
export interface FloatPlacement { top: number; left: number; width: number; maxHeight: number; side: "below" | "above" }

/** Room kept free at every edge of the visible viewport. */
export const FLOAT_MARGIN = 8;
/** Space between the anchor and the panel. */
export const FLOAT_GAP = 4;
/** The tallest a menu grows before it scrolls inside itself (nine rows). */
export const FLOAT_MAX_HEIGHT = 288;

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), Math.max(min, max));

/**
 * Below the anchor when the whole panel fits there (or when below has at least as much room as above), else above.
 * The panel is at least as wide as its anchor, never wider than the viewport less its margins, and moved sideways
 * to stay inside it; its height is capped by `maxHeight` and by the room on the chosen side.
 */
export function placeFloating(anchor: FloatBox, contentHeight: number, viewport: FloatBox, maxHeight = FLOAT_MAX_HEIGHT): FloatPlacement {
  const below = viewport.bottom - FLOAT_MARGIN - (anchor.bottom + FLOAT_GAP);
  const above = anchor.top - FLOAT_GAP - (viewport.top + FLOAT_MARGIN);
  const wanted = Math.min(Math.max(contentHeight, 0), maxHeight);
  const side = below >= wanted || below >= above ? "below" : "above";
  const room = Math.max(0, side === "below" ? below : above);
  const cap = Math.min(maxHeight, room);
  const height = Math.min(wanted, cap);
  const width = Math.min(Math.max(anchor.width, 0), Math.max(0, viewport.width - 2 * FLOAT_MARGIN));
  const left = clamp(anchor.left, viewport.left + FLOAT_MARGIN, viewport.right - FLOAT_MARGIN - width);
  // Above: the panel's bottom edge sits the gap above the anchor, whatever height it ends up with.
  const top = side === "below" ? anchor.bottom + FLOAT_GAP : Math.max(viewport.top + FLOAT_MARGIN, anchor.top - FLOAT_GAP - height);
  return { top, left, width, maxHeight: cap, side };
}

/** The part of the layout viewport the reader sees (pinch zoom and an on-screen keyboard shrink it). */
export function visibleViewport(): FloatBox {
  const view = window.visualViewport;
  const left = view?.offsetLeft ?? 0;
  const top = view?.offsetTop ?? 0;
  const width = view?.width ?? document.documentElement.clientWidth;
  const height = view?.height ?? window.innerHeight;
  return { top, left, width, height, right: left + width, bottom: top + height };
}

/** Whether any part of `box` shows: inside the visible viewport and inside every ancestor of `node` that clips. */
export function anchorShows(node: Element, box: FloatBox): boolean {
  const view = visibleViewport();
  if (box.bottom <= view.top || box.top >= view.bottom || box.right <= view.left || box.left >= view.right) return false;
  for (let parent = node.parentElement; parent && parent !== document.body && parent !== document.documentElement; parent = parent.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(parent);
    if (overflowX === "visible" && overflowY === "visible") continue;
    const clip = parent.getBoundingClientRect();
    if (box.bottom <= clip.top || box.top >= clip.bottom || box.right <= clip.left || box.left >= clip.right) return false;
  }
  return true;
}

const rules = new Map<string, string>();
/** undefined: not tried yet; null: this browser has no constructable stylesheets. */
let sheet: CSSStyleSheet | null | undefined;

function ownSheet(): CSSStyleSheet | null {
  if (sheet !== undefined) return sheet;
  try {
    const created = new CSSStyleSheet();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, created];
    sheet = created;
  } catch {
    sheet = null;
  }
  return sheet;
}

/** Whether panels can be given a geometry at all; without it a menu stays in the page flow. */
export function canFloat(): boolean {
  return ownSheet() !== null;
}

const px = (value: number) => (Math.round(value * 100) / 100) + "px";
/** Every number of a placement is finite: NaN or Infinity never reaches the stylesheet. */
const finite = (placement: FloatPlacement) => [placement.top, placement.left, placement.width, placement.maxHeight].every(Number.isFinite);
/** An element id the console made itself: letters, digits and dashes only, so it needs no escaping. */
const SAFE_ID = /^[A-Za-z][\w-]*$/;

/** Puts the panel with id `id` where `placement` says. Only numbers and the id are written. */
export function setFloatGeometry(id: string, placement: FloatPlacement): boolean {
  const target = ownSheet();
  if (!target || !SAFE_ID.test(id) || !finite(placement)) return false;
  rules.set(id, "#" + id + "{top:" + px(placement.top) + ";left:" + px(placement.left) + ";width:" + px(placement.width) + ";max-height:" + px(placement.maxHeight) + "}");
  target.replaceSync([...rules.values()].join("\n"));
  return true;
}

/** Takes the geometry of a closed panel away again. */
export function clearFloatGeometry(id: string): void {
  if (!rules.delete(id) || !sheet) return;
  sheet.replaceSync([...rules.values()].join("\n"));
}
