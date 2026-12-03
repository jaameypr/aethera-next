"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

/**
 * Lets a page give a human name to a URL segment the shell cannot resolve
 * on its own (a server id, a module id). The top bar breadcrumb reads it.
 *
 *   <CrumbLabel segment={server._id} label={server.name} />
 */
interface CrumbContextValue {
  labels: Record<string, string>;
  register: (segment: string, label: string) => void;
}

const CrumbContext = createContext<CrumbContextValue>({
  labels: {},
  register: () => {},
});

export function CrumbProvider({ children }: { children: React.ReactNode }) {
  const [labels, setLabels] = useState<Record<string, string>>({});

  const register = useCallback((segment: string, label: string) => {
    setLabels((prev) =>
      prev[segment] === label ? prev : { ...prev, [segment]: label },
    );
  }, []);

  const value = useMemo(() => ({ labels, register }), [labels, register]);
  return <CrumbContext.Provider value={value}>{children}</CrumbContext.Provider>;
}

export function useCrumbLabels() {
  return useContext(CrumbContext).labels;
}

export function CrumbLabel({ segment, label }: { segment: string; label: string }) {
  const { register } = useContext(CrumbContext);
  useEffect(() => {
    register(segment, label);
  }, [register, segment, label]);
  return null;
}
