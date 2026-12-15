"use client";

import { useMemo } from "react";
import { FileManager } from "@/components/files/file-manager";
import { useLocale } from "@/context/locale-context";
import { serverFileSource } from "./server-file-source";

/** The file manager on the folder of a Docker server. */
export function ServerFilesTab({ serverId }: { serverId: string }) {
  const { t } = useLocale();
  const source = useMemo(() => serverFileSource(serverId, t), [serverId, t]);
  return <FileManager source={source} />;
}
