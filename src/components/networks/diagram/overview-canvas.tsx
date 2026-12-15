"use client";

import { useMemo } from "react";
import { useLocale } from "@/context/locale-context";
import { Canvas } from "./canvas";
import type { Overview } from "./overview";
import { overviewPicture } from "./overview-picture";

/** The overview's diagram. The part of the page that brings the diagram library and dagre. */
export default function OverviewCanvas({ overview }: { overview: Overview }) {
  const { t, locale } = useLocale();
  const picture = useMemo(() => overviewPicture(overview, { t, locale }), [overview, t, locale]);
  return <Canvas picture={picture} label={t("networkDiagram.overview.label")} />;
}
