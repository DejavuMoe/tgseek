import type { IconAttrs } from "./icons.generated";

/**
 * The attributes of one icon node with its mask tokens scoped to one component instance: `id: "m0"` becomes
 * `<uid>-m0` and `mask: "m0"` becomes `url(#<uid>-m0)`. Vendored icons all name their masks alike, so without
 * this two icons on one page would draw each other's masks. Nodes without a mask are returned as they are.
 */
export function scopeAttrs(attrs: IconAttrs, uid: string): IconAttrs {
  if (attrs.id === undefined && attrs.mask === undefined) return attrs;
  return {
    ...attrs,
    ...(attrs.id !== undefined ? { id: uid + "-" + attrs.id } : {}),
    ...(attrs.mask !== undefined ? { mask: "url(#" + uid + "-" + attrs.mask + ")" } : {}),
  };
}
