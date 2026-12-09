/// <reference lib="dom" />
/// <reference lib="dom.iterable" />

/** Runs in Chromium on the production UI, including rows outside a scrollport. */
export async function measureLayout() {
  await document.fonts.ready;
  await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  const errors: string[] = [];
  let scrollableTables = 0;
  const isVisible = (element: Element) => element.getClientRects().length > 0
    && getComputedStyle(element).visibility === "visible";
  const clipping = (overflow: string) => ["hidden", "clip", "auto", "scroll"].includes(overflow);

  // Only honor clipping inside the cell. Clipping by the table's scrollport can hide
  // the bug until the operator scrolls, so that scrollport is intentionally excluded.
  function paintedRight(rect: DOMRect, from: Element | null, cell: HTMLTableCellElement): number {
    let { left, right, top, bottom } = rect;
    for (let element = from; element && element !== cell; element = element.parentElement) {
      const style = getComputedStyle(element);
      if (style.display === "inline" || style.display === "contents") continue;
      const box = element.getBoundingClientRect();
      if (clipping(style.overflowX)) {
        left = Math.max(left, box.left + element.clientLeft);
        right = Math.min(right, box.left + element.clientLeft + element.clientWidth);
      }
      if (clipping(style.overflowY)) {
        top = Math.max(top, box.top + element.clientTop);
        bottom = Math.min(bottom, box.top + element.clientTop + element.clientHeight);
      }
    }
    return right > left && bottom > top ? right : -Infinity;
  }

  if (document.documentElement.scrollWidth > innerWidth + 2) {
    errors.push("Page scrollWidth " + document.documentElement.scrollWidth + " exceeds viewport " + innerWidth);
  }
  for (const container of document.querySelectorAll<HTMLElement>(".main, .drawer, .drawer-header, .drawer-body, .drawer-footer")) {
    if (isVisible(container) && container.scrollWidth > container.clientWidth + 2) {
      errors.push(container.className + " horizontally overflows by " + (container.scrollWidth - container.clientWidth) + "px");
    }
  }

  const tables = [...document.querySelectorAll("table")].filter(isVisible);
  for (const [index, table] of tables.entries()) {
    const name = "Table " + (index + 1) + " (" + (table.tHead?.textContent?.trim() ?? "no header") + ")";
    const scrollport = table.closest<HTMLElement>(".table-scroll, .table-wrap");
    if (!scrollport || !["auto", "scroll"].includes(getComputedStyle(scrollport).overflowX)) {
      errors.push(name + " needs a horizontal scroll container");
    } else if (scrollport.scrollWidth > scrollport.clientWidth + 2) {
      const before = scrollport.scrollLeft;
      scrollport.scrollLeft = scrollport.scrollWidth;
      if (scrollport.scrollLeft > 2) scrollableTables++;
      else errors.push(name + " overflows its scroll container but cannot be scrolled");
      scrollport.scrollLeft = before;
    }
    for (const [rowIndex, row] of [...table.rows].entries()) {
      let previous: DOMRect | undefined;
      for (const [cellIndex, cell] of [...row.cells].filter(isVisible).entries()) {
        const boundary = cell.getBoundingClientRect();
        const location = name + ", row " + (rowIndex + 1) + ", cell " + (cellIndex + 1);
        if (previous && previous.right > boundary.left + 1) errors.push(location + " overlaps its previous cell");
        previous = boundary;

        for (const leaf of cell.querySelectorAll("*")) {
          if (leaf.childElementCount || !isVisible(leaf)) continue;
          const right = paintedRight(leaf.getBoundingClientRect(), leaf.parentElement, cell);
          if (right > boundary.right + 2) errors.push(location + " spills element <" + leaf.localName + "> by " + Math.ceil(right - boundary.right) + "px");
        }
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent?.trim() || !node.parentElement || !isVisible(node.parentElement)) continue;
          range.selectNodeContents(node);
          const right = Math.max(...[...range.getClientRects()].map((rect) => paintedRight(rect, node.parentElement, cell)));
          if (right > boundary.right + 2) {
            errors.push(location + " spills text " + JSON.stringify(node.textContent.trim().slice(0, 70)) + " by " + Math.ceil(right - boundary.right) + "px");
          }
        }
      }
    }
  }

  for (const list of document.querySelectorAll(".rail-list, .kb-files")) {
    const items = [...list.children].filter(isVisible).map((item) => item.getBoundingClientRect());
    for (const [index, item] of items.entries()) {
      if (index > 0 && items[index - 1]!.bottom > item.top + 1) {
        errors.push(list.className + " item " + (index + 1) + " overlaps its previous item");
      }
    }
  }
  return { errors, tables: tables.length, scrollableTables };
}
