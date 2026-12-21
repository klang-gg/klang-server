/**
 * The layout of a video grid: how many columns and of what size, so that N 16:9 tiles fit
 * in a space while being as big as possible (as in any video call app). Pure, so it can be
 * tested.
 */
interface Size {
  readonly width: number;
  readonly height: number;
}

interface Layout {
  width: number;
  height: number;
  columns: number;
}

export function layoutGrid(space: Size, count: number, gap: number, aspectRatio = 16 / 9): Layout {
  if (count <= 0 || space.width <= 0 || space.height <= 0) {
    return { width: 0, height: 0, columns: 1 };
  }
  let best: Layout = { width: 0, height: 0, columns: 1 };
  for (let columns = 1; columns <= count; columns++) {
    const rows = Math.ceil(count / columns);
    const byWidth = (space.width - (columns - 1) * gap) / columns;
    const byHeight = ((space.height - (rows - 1) * gap) / rows) * aspectRatio;
    const width = Math.floor(Math.min(byWidth, byHeight));
    if (width > best.width) {
      best = { width, height: Math.floor(width / aspectRatio), columns };
    }
  }
  return best;
}
