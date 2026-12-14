"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * Lets go of a modpack the panel keeps for the user until a server takes it
 * (DELETE /api/servers/mrpack/<id>). A kept pack takes one of the user's
 * open-upload places: one the wizard no longer uses must not hold it. A
 * failure is only logged; the panel sweeps what is left.
 */
export async function letGoOfPack(uploadId: string): Promise<void> {
  try {
    const res = await fetch(`/api/servers/mrpack/${encodeURIComponent(uploadId)}`, { method: "DELETE" });
    if (!res.ok && res.status !== 404) console.warn(`[mrpack] The kept pack ${uploadId} was not let go of: ${res.status}`);
  } catch (err) {
    console.warn(`[mrpack] The kept pack ${uploadId} was not let go of:`, err);
  }
}

/**
 * The wizard's kept pack, `uploadId`: when another takes its place, when it
 * is cleared (the wizard reset) and when the wizard goes away, the pack it
 * had is let go of, unless a server took it. Say so with the call this gives
 * back, once the server is created with it.
 */
export function useKeptPack(uploadId: string | undefined): () => void {
  const current = useRef<string | undefined>(uploadId);
  const taken = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    const before = current.current;
    current.current = uploadId;
    if (before === uploadId) return;
    if (before && !taken.current) void letGoOfPack(before);
    // A new pack is the wizard's own until a server takes it.
    taken.current = false;
  }, [uploadId]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      // Gone for good only if it is not mounted again at once (as React's
      // strict mode does with every component in development).
      setTimeout(() => {
        if (!mounted.current && current.current && !taken.current) void letGoOfPack(current.current);
      }, 0);
    };
  }, []);

  return useCallback(() => {
    taken.current = true;
  }, []);
}
