"use client";

import { useMediaQuery, useStoredText } from "@/lib/hooks/use-client-store";

export const NETWORK_VIEWS = ["logical", "physical", "list"] as const;
export type NetworkView = (typeof NETWORK_VIEWS)[number];

/**
 * The view of the networks' page a user chose last, kept in their browser
 * under their id: another user of it has their own, and so does the same
 * user's phone, where the list comes first.
 */
export function useNetworkView(userId: string): [NetworkView, (view: NetworkView) => void] {
  const [stored, store] = useStoredText(`aethera:network-view:${userId}`);
  const narrow = useMediaQuery("(max-width: 767px)");
  const chosen = NETWORK_VIEWS.find((view) => view === stored);
  return [chosen ?? (narrow ? "list" : "logical"), store];
}
