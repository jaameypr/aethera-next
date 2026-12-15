"use client";

import { useMemo } from "react";
import { useLocale } from "@/context/locale-context";
import type { NetworkState } from "@/lib/networks/state-types";
import { Canvas } from "./canvas";
import type { Places } from "./model";
import { logicalPicture, physicalPicture } from "./network-picture";

/** The side panel and the space around it. */
const SIDE_PANEL_PX = 350;

/** A network's diagram, in one of its two views. The part of the page that brings the diagram library. */
export default function NetworkCanvas({
  state,
  places,
  view,
  open,
  onOpen,
  panelOver,
}: {
  state: NetworkState;
  places: Places;
  view: "logical" | "physical";
  open: string | null;
  onOpen: (id: string) => void;
  /** The side panel lies over the right of it when something is open. */
  panelOver: boolean;
}) {
  const { t, locale } = useLocale();
  const picture = useMemo(
    () => (view === "logical" ? logicalPicture : physicalPicture)(state, places, { t, locale }),
    [state, places, view, t, locale],
  );
  return <Canvas picture={picture} label={t(`networkDiagram.label.${view}`)} open={open} onOpen={onOpen} covered={panelOver ? SIDE_PANEL_PX : 0} />;
}
