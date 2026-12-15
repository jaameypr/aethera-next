"use client";

import "@xyflow/react/dist/base.css";

import { memo, useCallback, useEffect, useMemo, useRef, type CSSProperties } from "react";
import {
  BaseEdge,
  Handle,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import { Maximize, Minus, Plus, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useLocale } from "@/context/locale-context";
import { useTheme } from "@/context/theme-context";
import { useMediaQuery } from "@/lib/hooks/use-client-store";
import { cn } from "@/lib/utils";
import type { BoxKind, LineLook, Picture, PictureBox, PictureLine, Tone } from "./picture";

/**
 * Draws a picture (picture.ts) to look at: zoom and pan, and a click on a
 * box says which one it was. Nothing in it can be moved, joined, marked for
 * editing or deleted, and no key or menu does any of that.
 *
 * Loaded only by the pages with a diagram (next/dynamic), since the library
 * is large. All texts are text children: they come from CloudNet, plugins
 * and players.
 */

type BoxNode = Node<{ box: PictureBox; chosen: boolean }, "box">;
type LineEdge = Edge<{ line: PictureLine }, "line">;

const DOT: Record<Tone, string> = {
  running: "bg-brand",
  inRound: "bg-warning",
  // A server takes up to a minute to start: one sees that it is at it.
  starting: "bg-info animate-pulse-soft",
  stopping: "bg-muted-foreground animate-pulse-soft",
  stopped: "bg-muted-foreground",
  away: "bg-destructive",
};

// The boxes that lines go behind are not see-through.
const LOOK: Record<BoxKind, string> = {
  players: "rounded-full border border-input bg-surface items-center justify-center text-center",
  cell: "rounded-lg border border-input bg-surface px-3 justify-center",
  proxy: "rounded-lg border border-brand bg-surface px-3 justify-center",
  task: "rounded-xl border border-dashed border-input bg-card px-3 pt-2",
  machine: "rounded-xl border border-info/60 bg-info-muted px-4 pt-3",
  frame: "rounded-lg border border-border bg-card items-center justify-center",
  joint: "rounded-full bg-muted-foreground",
  panel: "rounded-lg border border-brand bg-surface px-3 justify-center",
  network: "rounded-lg border border-input bg-surface px-3 justify-center",
};

/** Large boxes lie under the lines, small ones over them. */
const LEVEL: Record<BoxKind, number> = {
  machine: 0,
  task: 0,
  frame: 1,
  joint: 3,
  players: 3,
  cell: 3,
  proxy: 3,
  panel: 3,
  network: 3,
};
const LINE_LEVEL = 2;

const BoxView = memo(function BoxView({ box, chosen, onOpen }: { box: PictureBox; chosen: boolean; onOpen?: (id: string) => void }) {
  const className = cn(
    "flex h-full w-full flex-col text-left text-foreground",
    LOOK[box.kind],
    box.tone === "starting" && "border-info bg-linear-to-r from-info-muted to-info-muted",
    box.tone === "stopped" && "border-dashed",
    // Grey, but as easy to read as the rest.
    box.old && "border-dashed border-muted-foreground/50 bg-muted bg-none text-muted-foreground grayscale",
    chosen && "ring-2 ring-ring",
  );
  const inside = (
    <>
      {box.title && (
        <span className="flex max-w-full items-center gap-1.5">
          <span className="truncate text-[13px] font-semibold leading-tight">{box.title}</span>
          {box.marks?.map((mark) => (
            <span key={mark} className="shrink-0 rounded-full bg-warning-muted px-1.5 text-[10px] font-medium leading-4 text-warning">
              {mark}
            </span>
          ))}
        </span>
      )}
      {box.lines.map((line, i) => (
        <span key={i} className="flex max-w-full items-center gap-1.5 text-[11px] leading-snug text-muted-foreground">
          {i === 0 && box.tone && <span className={cn("h-2 w-2 shrink-0 rounded-full", DOT[box.tone])} />}
          <span className="truncate tabular-nums">{line}</span>
        </span>
      ))}
    </>
  );
  const { opens } = box;
  if (!opens || !onOpen) return <div className={className}>{inside}</div>;
  return (
    <button
      type="button"
      title={box.title}
      aria-label={box.label}
      aria-pressed={chosen}
      onClick={() => onOpen(opens)}
      className={cn(className, "focus-ring pointer-events-auto min-h-0 cursor-pointer transition-colors hover:border-ring")}
    >
      {inside}
    </button>
  );
});

/** A box's two ends for lines, in its markup: not to be seen, and no line can be drawn from or to them. */
function Ends() {
  return (["target", "source"] as const).map((type) => (
    <Handle
      key={type}
      type={type}
      position={type === "target" ? Position.Top : Position.Bottom}
      isConnectable={false}
      isConnectableStart={false}
      isConnectableEnd={false}
      className="invisible"
    />
  ));
}

const STROKE: Record<LineLook, CSSProperties> = {
  live: { stroke: "var(--brand)", strokeOpacity: 0.65 },
  idle: { stroke: "var(--muted-foreground)", strokeOpacity: 0.5, strokeDasharray: "3 5" },
  away: { stroke: "var(--destructive)", strokeOpacity: 0.55, strokeDasharray: "6 5" },
  // Solid, as the one line here that says two things are joined.
  cluster: { stroke: "var(--info)", strokeOpacity: 0.8 },
};

function LineView({ id, data }: EdgeProps<LineEdge>) {
  if (!data) return null;
  const { path, width, look, text } = data.line;
  return (
    <>
      <BaseEdge id={id} path={path} interactionWidth={0} style={{ ...STROKE[look], strokeWidth: width, strokeLinecap: "round" }} />
      {text && (
        <text
          x={text.x}
          y={text.y}
          textAnchor="middle"
          dominantBaseline="middle"
          // The halo keeps the number readable on its line.
          style={{ fill: "var(--foreground)", stroke: "var(--surface)", strokeWidth: 4, paintOrder: "stroke", fontSize: 11, fontWeight: 600 }}
        >
          {text.value}
        </text>
      )}
    </>
  );
}

const EDGE_TYPES = { line: LineView };
/** Room around the whole of it; at the bottom also for the buttons. */
const VIEW = { padding: { x: "24px", top: "24px", bottom: "64px" }, maxZoom: 1, minZoom: 0.1 } as const;
const PANNED_MS = 200;
/** Below it a box's small text cannot be read. */
const READABLE_ZOOM = 0.6;

/**
 * What the library fixes a line to: without it a line is not drawn. The lines
 * bring their own way, so where it is does not matter. Given with the box, a
 * line is there at once; once the library has measured the box it takes those
 * in the markup (Ends) instead.
 */
const HANDLES: NonNullable<Node["handles"]> = [
  { type: "target", position: Position.Top, x: 0, y: 0, width: 1, height: 1 },
  { type: "source", position: Position.Bottom, x: 0, y: 0, width: 1, height: 1 },
];

export interface CanvasProps {
  picture: Picture;
  /** What the whole of it shows, for a screen reader. */
  label: string;
  /** The id that is open in the side panel. */
  open?: string | null;
  onOpen?: (id: string) => void;
  /** So much of it (px, on the right) is under the side panel while something is open. */
  covered?: number;
}

function Drawing({ picture, label, open = null, onOpen, covered = 0 }: CanvasProps) {
  const { t } = useLocale();
  const { theme } = useTheme();
  const still = useMediaQuery("(prefers-reduced-motion: reduce)");
  const { fitView, zoomIn, zoomOut, setCenter, getViewport, setViewport } = useReactFlow();
  const field = useRef<HTMLDivElement>(null);
  const duration = still ? 0 : PANNED_MS;
  /** Somebody moved the view: from then on it stays where they left it. */
  const moved = useRef(false);

  const openRef = useRef(onOpen);
  useEffect(() => {
    openRef.current = onOpen;
  });
  const clickable = onOpen !== undefined;
  const choose = useCallback((id: string) => openRef.current?.(id), []);
  const nodeTypes = useMemo(
    () => ({
      box: ({ data }: NodeProps<BoxNode>) => (
        <>
          <BoxView box={data.box} chosen={data.chosen} onOpen={clickable ? choose : undefined} />
          <Ends />
        </>
      ),
    }),
    [choose, clickable],
  );

  const nodes = useMemo(
    () =>
      picture.boxes.map(
        (box): BoxNode => ({
          id: box.id,
          type: "box",
          position: { x: box.x, y: box.y },
          width: box.width,
          height: box.height,
          // Known before the library measures it: so it can be shown whole at once.
          measured: { width: box.width, height: box.height },
          zIndex: LEVEL[box.kind],
          handles: HANDLES,
          data: { box, chosen: open !== null && box.id === open },
        }),
      ),
    [picture, open],
  );
  const edges = useMemo(
    () =>
      picture.lines.map(
        (line): LineEdge => ({ id: line.id, type: "line", source: line.from, target: line.to, zIndex: LINE_LEVEL, data: { line } }),
      ),
    [picture],
  );

  // Another arrangement (a new game mode, a new machine) is shown whole, unless somebody looks closer.
  const { shape } = picture;
  useEffect(() => {
    if (!moved.current) void fitView(VIEW);
  }, [shape, fitView]);

  // The box that was opened is not left under the side panel.
  const boxes = useRef(picture.boxes);
  useEffect(() => {
    boxes.current = picture.boxes;
  });
  useEffect(() => {
    const box = open === null || covered === 0 ? undefined : boxes.current.find((b) => b.id === open);
    if (!box) return;
    const { x, y, zoom } = getViewport();
    const under = (box.x + box.width) * zoom + x - ((field.current?.clientWidth ?? 0) - covered);
    // A box wider than what is free keeps its left side in view.
    const free = box.x * zoom + x - 12;
    if (under > 0 && free > 0) void setViewport({ x: x - Math.min(under, free), y, zoom }, { duration });
  }, [open, covered, duration, getViewport, setViewport]);

  /** A box reached with the keyboard comes into view, if it is not there already or is too small to read. */
  function follow(target: EventTarget) {
    if (!(target instanceof HTMLElement) || !target.matches("button:focus-visible")) return;
    const id = target.closest(".react-flow__node")?.getAttribute("data-id");
    const box = picture.boxes.find((b) => b.id === id);
    if (!box) return;
    const at = getViewport();
    const left = box.x * at.zoom + at.x;
    const top = box.y * at.zoom + at.y;
    const { clientWidth = 0, clientHeight = 0 } = field.current ?? {};
    const inView =
      left >= 0 && top >= 0 && left + box.width * at.zoom <= clientWidth - (open === null ? 0 : covered) && top + box.height * at.zoom <= clientHeight;
    if (inView && at.zoom >= READABLE_ZOOM) return;
    moved.current = true;
    const zoom = Math.max(at.zoom, READABLE_ZOOM);
    // Of a large box its title counts.
    void setCenter(box.x + box.width / 2, box.y + Math.min(box.height, 120) / 2, { zoom, duration });
  }

  function showAll() {
    moved.current = false;
    void fitView({ ...VIEW, duration });
  }

  return (
    <ReactFlow
      ref={field}
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={EDGE_TYPES}
      forceColorMode={theme}
      style={{ background: "transparent" }}
      aria-label={label}
      onFocus={(e) => follow(e.target)}
      onMoveStart={(event) => {
        if (event) moved.current = true;
      }}
      fitView
      fitViewOptions={VIEW}
      minZoom={VIEW.minZoom}
      maxZoom={2}
      zIndexMode="manual"
      // To look at only: nothing is moved, joined, marked or deleted.
      nodesDraggable={false}
      nodesConnectable={false}
      nodesFocusable={false}
      edgesFocusable={false}
      edgesReconnectable={false}
      elementsSelectable={false}
      connectOnClick={false}
      disableKeyboardA11y
      deleteKeyCode={null}
      selectionKeyCode={null}
      multiSelectionKeyCode={null}
      panActivationKeyCode={null}
      // The wheel scrolls the page; with Ctrl, or two fingers, it zooms.
      zoomOnScroll={false}
      preventScrolling={false}
      zoomOnDoubleClick={false}
    >
      <Panel position="bottom-left" className="!m-3 flex gap-1.5">
        <Tool name={t("networkDiagram.zoomIn")} icon={Plus} onClick={() => void zoomIn({ duration })} />
        <Tool name={t("networkDiagram.zoomOut")} icon={Minus} onClick={() => void zoomOut({ duration })} />
        <Tool name={t("networkDiagram.showAll")} icon={Maximize} onClick={showAll} />
      </Panel>
    </ReactFlow>
  );
}

function Tool({ name, icon: Icon, onClick }: { name: string; icon: LucideIcon; onClick: () => void }) {
  return (
    <Button type="button" variant="outline" size="icon" aria-label={name} title={name} onClick={onClick} className="h-9 w-9 bg-surface">
      <Icon className="h-4 w-4" />
    </Button>
  );
}

export function Canvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <Drawing {...props} />
    </ReactFlowProvider>
  );
}
