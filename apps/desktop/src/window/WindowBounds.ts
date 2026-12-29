import * as Electron from "electron";

export type DisplayBounds = Pick<Electron.Rectangle, "x" | "y" | "width" | "height">;

function overlapArea(left: DisplayBounds, right: DisplayBounds): number {
  const width = Math.min(left.x + left.width, right.x + right.width) - Math.max(left.x, right.x);
  const height = Math.min(left.y + left.height, right.y + right.height) - Math.max(left.y, right.y);
  return width > 0 && height > 0 ? width * height : 0;
}

export function displayMatching(
  bounds: DisplayBounds,
  displays: readonly DisplayBounds[],
): DisplayBounds | undefined {
  let match: DisplayBounds | undefined;
  let matchArea = 0;
  for (const display of displays) {
    const area = overlapArea(bounds, display);
    if (area > matchArea) {
      match = display;
      matchArea = area;
    }
  }
  return match;
}

export function readDisplayBoundsOrEmpty(
  kind: "bounds" | "workArea" = "bounds",
): readonly DisplayBounds[] {
  try {
    return Electron.screen.getAllDisplays().map((display) => display[kind] ?? display.bounds);
  } catch {
    return [];
  }
}

export function windowBoundsEqual(left: DisplayBounds, right: DisplayBounds): boolean {
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}
