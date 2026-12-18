/**
 * What a page shows on top of itself (a drawer, the palette, a confirmation) as one value: two overlays can never
 * be open at once, and opening one says what it was opened for. `M` maps each kind to the data it carries.
 */
export type Overlay<M extends Record<string, object>> =
  | { kind: "none" }
  | { [K in keyof M & string]: { kind: K } & M[K] }[keyof M & string];

export const none: { kind: "none" } = { kind: "none" };

export function open<M extends Record<string, object>, K extends keyof M & string>(kind: K, data: M[K]): Overlay<M> {
  return { ...data, kind } as Overlay<M>;
}

export function close<M extends Record<string, object>>(): Overlay<M> {
  return none;
}

export function is<M extends Record<string, object>, K extends keyof M & string>(
  overlay: Overlay<M>, kind: K,
): overlay is Extract<Overlay<M>, { kind: K }> {
  return overlay.kind === kind;
}

export const isOpen = <M extends Record<string, object>>(overlay: Overlay<M>): boolean => overlay.kind !== "none";

/** Closes the overlay only when it is of `kind` (a drawer closing itself never closes a newer one). */
export function closeIf<M extends Record<string, object>>(overlay: Overlay<M>, kind: keyof M & string): Overlay<M> {
  return overlay.kind === kind ? none : overlay;
}

/** Opens `next` unless `blocked` (a modal is up): the request is refused rather than stacked. */
export function openUnless<M extends Record<string, object>>(overlay: Overlay<M>, next: Overlay<M>, blocked: boolean): Overlay<M> {
  return blocked ? overlay : next;
}
