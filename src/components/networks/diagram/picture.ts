/**
 * What a diagram draws: boxes and lines with their places worked out, and
 * the texts on them. Made by network-picture.ts and overview-picture.ts, drawn
 * by canvas.tsx, which decides nothing. Pure geometry, no library.
 */

export interface Point {
  x: number;
  y: number;
}

export interface Rect extends Point {
  width: number;
  height: number;
}

/** What state a box is in: its dot and its colour. The text says it as well. */
export type Tone = "running" | "inRound" | "starting" | "stopping" | "stopped" | "away";

export type BoxKind =
  /** The players, above everything. */
  | "players"
  /** A service, or one "and 12 more" cell. */
  | "cell"
  /** A proxy of its own. */
  | "proxy"
  /** A game mode with its servers. */
  | "task"
  /** A machine with its services. */
  | "machine"
  /** A frame inside a machine, where the lines to its servers end. */
  | "frame"
  /** Where lines part on their way to several rows. Says nothing. */
  | "joint"
  /** The panel, and a network, in the overview. */
  | "panel"
  | "network";

export interface PictureBox extends Rect {
  id: string;
  kind: BoxKind;
  title: string;
  /** Small lines under the title. */
  lines: string[];
  tone?: Tone;
  /** Only the last that was known: greyed out. */
  old?: boolean;
  /** Short words next to the title. */
  marks?: string[];
  /** What the side panel shows after a click; without it the box is no button. */
  opens?: string;
  /** Everything the box says, for a screen reader. */
  label?: string;
}

export type LineLook = "live" | "idle" | "away" | "cluster";

export interface PictureLine {
  id: string;
  from: string;
  to: string;
  path: string;
  width: number;
  look: LineLook;
  text?: { value: string; x: number; y: number };
}

export interface Picture {
  boxes: PictureBox[];
  lines: PictureLine[];
  /** Changes when there is another arrangement of the large boxes, not when one of them fills up. */
  shape: string;
}

const IDLE_WIDTH = 1.5;
const WIDEST = 9;

/** How thick a line is for so many players: grows fast at first, so that 3 and 30 differ. */
export function lineWidth(players: number | null): number {
  if (!players || players < 0) return IDLE_WIDTH;
  return Math.round(Math.min(WIDEST, IDLE_WIDTH + Math.sqrt(players) * 0.8) * 10) / 10;
}

const round = (n: number) => Math.round(n * 10) / 10;

/** From above to below: leaves and arrives straight down. */
export function curveDown(from: Point, to: Point): string {
  const middle = round((from.y + to.y) / 2);
  return `M${round(from.x)},${round(from.y)} C${round(from.x)},${middle} ${round(to.x)},${middle} ${round(to.x)},${round(to.y)}`;
}

/** From left to right, through every point: leaves and arrives level. */
export function curveRight(points: readonly Point[]): string {
  let path = `M${round(points[0].x)},${round(points[0].y)}`;
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1];
    const to = points[i];
    const middle = round((from.x + to.x) / 2);
    path += ` C${middle},${round(from.y)} ${middle},${round(to.y)} ${round(to.x)},${round(to.y)}`;
  }
  return path;
}

const CORNER = 10;

/** Straight pieces with rounded corners. */
export function elbow(points: readonly Point[]): string {
  const way = points.filter((p, i) => i === 0 || p.x !== points[i - 1].x || p.y !== points[i - 1].y);
  let path = `M${round(way[0].x)},${round(way[0].y)}`;
  for (let i = 1; i < way.length; i++) {
    const at = way[i];
    const next = way[i + 1];
    if (!next) {
      path += ` L${round(at.x)},${round(at.y)}`;
      break;
    }
    const before = way[i - 1];
    const toward = (p: Point): Point => {
      const length = Math.hypot(p.x - at.x, p.y - at.y);
      const r = Math.min(CORNER, length / 2);
      return { x: at.x + ((p.x - at.x) / length) * r, y: at.y + ((p.y - at.y) / length) * r };
    };
    const a = toward(before);
    const b = toward(next);
    path += ` L${round(a.x)},${round(a.y)} Q${round(at.x)},${round(at.y)} ${round(b.x)},${round(b.y)}`;
  }
  return path;
}

/** `widths` side by side with `gap` between them, the middle of it all at 0: where each starts. */
export function centred(widths: readonly number[], gap: number): number[] {
  const all = widths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, widths.length - 1);
  let x = -all / 2;
  return widths.map((w) => {
    const at = x;
    x += w + gap;
    return at;
  });
}
