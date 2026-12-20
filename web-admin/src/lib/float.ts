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

/** The computed style properties that decide whether an element clips its descendants and what contains them. */
export interface ClipStyle {
  position: string; overflowX: string; overflowY: string; display: string;
  transform: string; perspective: string; filter: string;
  backdropFilter?: string; contain?: string; willChange?: string; clipPath?: string;
}
/** One ancestor of the anchor, nearest first: its style, and its rectangle (read only when it is needed). */
export interface ClipStep { style: ClipStyle; rect: () => FloatBox }

/** Whether an element is the containing block of its `position: fixed` descendants (instead of the viewport). */
export function trapsFixed(cs: ClipStyle): boolean {
  return cs.transform !== "none" || cs.perspective !== "none" || cs.filter !== "none"
    || (!!cs.backdropFilter && cs.backdropFilter !== "none")
    || (!!cs.contain && /\b(?:paint|layout|strict|content)\b/.test(cs.contain))
    || (!!cs.willChange && /\b(?:transform|perspective|filter|backdrop-filter)\b/.test(cs.willChange));
}

/** Every edge of a rectangle is a finite number: a NaN or an infinite edge never counts as showing. */
const finiteBox = (b: FloatBox) => [b.top, b.left, b.right, b.bottom].every(Number.isFinite);

/**
 * Whether any part of `box` shows inside `viewport` and inside every ancestor that clips it. An ancestor clips only
 * what it contains: a `position: fixed` box (a drawer, a dialog) escapes every ancestor above it unless one of them
 * traps fixed descendants (a transform, a filter, `contain`), and a `position: absolute` box escapes the static
 * ancestors between it and its positioned containing block. Each overflow axis clips on its own; an element with
 * `display: contents` has no box and clips nothing. A `clip-path` clips on both axes (to the element's box, which is
 * the most it can show). A rectangle with an edge that is not a finite number never shows.
 */
export function clipChainShows(box: FloatBox, viewport: FloatBox, ancestors: readonly ClipStep[], nodePosition = "static"): boolean {
  if (!finiteBox(box) || !finiteBox(viewport)) return false;
  if (box.bottom <= viewport.top || box.top >= viewport.bottom || box.right <= viewport.left || box.left >= viewport.right) return false;
  let inFixed = nodePosition === "fixed";
  let inAbsolute = nodePosition === "absolute";
  for (const { style: cs, rect } of ancestors) {
    if (inFixed) {
      if (!trapsFixed(cs)) continue;
      inFixed = false;
    } else if (inAbsolute) {
      if (cs.position === "static" && !trapsFixed(cs)) continue;
      inAbsolute = false;
    }
    if (cs.display !== "contents") {
      const hasClipPath = !!cs.clipPath && cs.clipPath !== "none";
      const clipX = cs.overflowX !== "visible" || hasClipPath;
      const clipY = cs.overflowY !== "visible" || hasClipPath;
      if (clipX || clipY) {
        const clip = rect();
        if (!finiteBox(clip)) return false;
        if ((clipY && (box.bottom <= clip.top || box.top >= clip.bottom)) || (clipX && (box.right <= clip.left || box.left >= clip.right))) return false;
      }
    }
    if (cs.position === "fixed") {
      inFixed = true;
      inAbsolute = false;
    } else if (cs.position === "absolute") {
      inAbsolute = true;
    }
  }
  return true;
}

/** Whether any part of `box` shows: inside the visible viewport and inside every ancestor of `node` that clips it. */
export function anchorShows(node: Element, box: FloatBox): boolean {
  const ancestors: ClipStep[] = [];
  for (let parent = node.parentElement; parent && parent !== document.body && parent !== document.documentElement; parent = parent.parentElement) {
    const element = parent;
    ancestors.push({ style: getComputedStyle(element), rect: () => element.getBoundingClientRect() });
  }
  return clipChainShows(box, visibleViewport(), ancestors, getComputedStyle(node).position);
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
