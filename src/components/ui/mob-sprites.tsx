import type { CSSProperties, ReactNode } from "react";

/**
 * Two small mobs for the notifications of the moments that matter on a
 * server page: a sheep that hops when a server has come up, and a green one
 * that pops when a container is blown away.
 *
 * They are drawn here, pixel by pixel, on a 14 x 14 grid; no game textures.
 * How they move is in globals.css ("Mobs in notifications"): once, and not at
 * all for people who asked their system for less motion, who see the mob
 * standing still.
 */

const GRID = 14;
/** Screen pixels per pixel of the drawing. */
const SCALE = 2;

/** Rows of characters: one character is one pixel, "." is nothing. */
function Pixels({ rows, colors }: { rows: readonly string[]; colors: Record<string, string> }) {
  const runs: ReactNode[] = [];

  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      const color = row[x];
      let end = x + 1;
      while (row[end] === color) end += 1;
      if (color !== ".") {
        runs.push(
          <rect key={`${x}-${y}`} x={x} y={y} width={end - x} height={1} fill={colors[color]} />,
        );
      }
      x = end;
    }
  });

  return <>{runs}</>;
}

/** Decoration: the notification's text says what happened. */
function Mob({ kind, children }: { kind: string; children: ReactNode }) {
  return (
    <span data-mob={kind} aria-hidden="true" className="mob">
      <svg
        viewBox={`0 0 ${GRID} ${GRID}`}
        width={GRID * SCALE}
        height={GRID * SCALE}
        shapeRendering="crispEdges"
        focusable="false"
      >
        {children}
      </svg>
    </span>
  );
}

const SHEEP = [
  "..............",
  "..............",
  "..............",
  ".........WWWW.",
  ".WWWWWWWWWFFF.",
  ".WWsWWWsWWFEF.",
  ".WWWWWWWWWFFN.",
  ".WWWWsWWW.FF..",
  ".WsWWWWWW.....",
  ".ssssssss.....",
  "..ss...ss.....",
  "..LL...LL.....",
  "..HH...HH.....",
  "..............",
] as const;

const SHEEP_COLORS = {
  W: "#f3f1ec", // wool
  s: "#c9c5bb", // wool in the shade
  F: "#e2b99b", // face
  E: "#231f20", // eye
  N: "#e58f9b", // nose
  L: "#d8ab8b", // leg
  H: "#6f5a4c", // hoof
};

/** Hops twice, then stands. */
export function HoppingSheep() {
  return (
    <Mob kind="sheep">
      <rect className="mob-sheep-shadow" x={1} y={13} width={8} height={1} fill="#000" opacity={0.3} />
      <g className="mob-sheep-body">
        <Pixels rows={SHEEP} colors={SHEEP_COLORS} />
      </g>
    </Mob>
  );
}

const POPPER = [
  "..............",
  "..............",
  "..glgggdgglg..",
  "..ggdgglgggd..",
  "..gkkglgdkkg..",
  "..lkkggggkkg..",
  "..gggdkkgggl..",
  "..dggkkkkglg..",
  "..gglkkkkggd..",
  "..lggkggkdgg..",
  "..ggdgglgggl..",
  "..dglggdgglg..",
  "..............",
  "..............",
] as const;

const GREEN = "#5cb649";
const LIGHT_GREEN = "#84d162";
const DARK_GREEN = "#3d8c39";

const POPPER_COLORS = {
  g: GREEN,
  l: LIGHT_GREEN,
  d: DARK_GREEN,
  k: "#132010", // face
};

/** The pieces it bursts into: where each starts, how big it is, where it flies. */
const BITS = [
  { x: 5, y: 5, size: 2, fill: GREEN, dx: -4, dy: -4 },
  { x: 7, y: 5, size: 2, fill: LIGHT_GREEN, dx: 4, dy: -2 },
  { x: 5, y: 7, size: 2, fill: DARK_GREEN, dx: -4, dy: 2 },
  { x: 7, y: 7, size: 2, fill: GREEN, dx: 4, dy: 4 },
  { x: 6, y: 4, size: 1, fill: LIGHT_GREEN, dx: 0, dy: -6 },
  { x: 4, y: 6, size: 1, fill: DARK_GREEN, dx: -6, dy: 0 },
  { x: 9, y: 6, size: 1, fill: GREEN, dx: 6, dy: -2 },
  { x: 7, y: 9, size: 1, fill: LIGHT_GREEN, dx: 2, dy: 4 },
] as const;

/** What is left lying where it stood. */
const RUBBLE = [
  "..............",
  "..............",
  "..............",
  "..............",
  "..............",
  "..............",
  "..............",
  "..............",
  "..............",
  "..............",
  "......gl......",
  ".....dgg.l....",
  "...lggdglg....",
  "..dgglggdgg.d.",
] as const;

/** Flashes white twice, then bursts into pieces. */
export function PoppingMob() {
  return (
    <Mob kind="popper">
      <g className="mob-pop-rubble">
        <Pixels rows={RUBBLE} colors={POPPER_COLORS} />
      </g>
      <g className="mob-pop-head">
        <Pixels rows={POPPER} colors={POPPER_COLORS} />
        <rect className="mob-pop-flash" x={2} y={2} width={10} height={10} fill="#fff" />
      </g>
      {BITS.map((bit, i) => (
        <rect
          key={i}
          className="mob-pop-bit"
          x={bit.x}
          y={bit.y}
          width={bit.size}
          height={bit.size}
          fill={bit.fill}
          style={{ "--dx": `${bit.dx}px`, "--dy": `${bit.dy}px` } as CSSProperties}
        />
      ))}
    </Mob>
  );
}

/**
 * Options for a notification (sonner) that put a mob where its icon goes;
 * that spot is made big enough for it.
 */
export function withMob(mob: ReactNode) {
  return { icon: mob, classNames: { icon: "mob-toast-icon" } };
}
