/**
 * Disk cache for backend model catalogs.
 *
 * T3 Code spawns the router fresh for every probe/instance check and expects a
 * fast `session/new`. Cold-starting both backends (zcode app-server spawn +
 * opencode acp probe) can take 10-20s, which outruns the client's provisional
 * snapshot window. The cache makes every spawn after the first instant; stale
 * entries are served immediately and refreshed in the background.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BackendModel } from "./backends/types.ts";

export interface CachedCatalog {
  /** Bumped when the advertised catalog shape changes (ids, collapsed models). */
  version?: number;
  savedAtMs: number;
  backends: Array<{ backend: string; models: BackendModel[] }>;
}

const CACHE_VERSION = 3;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

const cachePath = () => join(homedir(), ".model-router", "catalog-cache.json");

export function loadCatalogCache(): CachedCatalog | null {
  try {
    const raw = JSON.parse(readFileSync(cachePath(), "utf8")) as CachedCatalog;
    if (!raw || !Array.isArray(raw.backends) || raw.version !== CACHE_VERSION) return null;
    return raw;
  } catch {
    return null;
  }
}

export function isCacheFresh(cache: CachedCatalog): boolean {
  return Date.now() - cache.savedAtMs < CACHE_TTL_MS;
}

export function saveCatalogCache(backends: CachedCatalog["backends"]): void {
  try {
    mkdirSync(join(homedir(), ".model-router"), { recursive: true });
    writeFileSync(
      cachePath(),
      JSON.stringify({ version: CACHE_VERSION, savedAtMs: Date.now(), backends } satisfies CachedCatalog),
    );
  } catch {
    // Cache write failures are non-fatal.
  }
}
