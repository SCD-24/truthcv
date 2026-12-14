import { createContext, useCallback, useContext, useMemo, useRef, type ReactNode } from "react";
import { listConnectionModels } from "../api/client";
import type { ModelInfo } from "../api/types";

type ConnectionModelsLoader = (conn: string) => Promise<ModelInfo[]>;

const ConnectionModelsContext = createContext<ConnectionModelsLoader | null>(null);

/** Scoped per-mount cache that deduplicates concurrent and repeated
 * `listConnectionModels(conn)` calls across sibling `ModelRoutePicker`
 * instances on ModelRoutingPage without polluting standalone picker tests. */
export function ConnectionModelsProvider({ children }: { children: ReactNode }) {
  const inflightRef = useRef<Map<string, Promise<ModelInfo[]>>>(new Map());

  const loadModels = useCallback<ConnectionModelsLoader>((conn) => {
    const existing = inflightRef.current.get(conn);
    if (existing) return existing;
    const req = listConnectionModels(conn)
      .then((list) => list ?? [])
      .catch((err) => {
        inflightRef.current.delete(conn);
        throw err;
      });
    inflightRef.current.set(conn, req);
    return req;
  }, []);

  const value = useMemo(() => loadModels, [loadModels]);
  return (
    <ConnectionModelsContext.Provider value={value}>
      {children}
    </ConnectionModelsContext.Provider>
  );
}

/** Returns the scoped model-list loader if inside a provider, else calls
 * `listConnectionModels` directly. */
export function useConnectionModelsLoader(): ConnectionModelsLoader {
  const fromContext = useContext(ConnectionModelsContext);
  return useCallback(
    async (conn: string) => {
      if (fromContext) return fromContext(conn);
      return (await listConnectionModels(conn)) ?? [];
    },
    [fromContext],
  );
}
