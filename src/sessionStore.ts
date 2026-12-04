/**
 * Persistence for router sessions.
 *
 * T3 Code releases idle provider sessions (and kills the router process), then
 * resumes the thread with `session/resume`. A fresh router process has no
 * in-memory sessions, so the mapping router session → backend native session
 * must survive on disk. Keeping one file per session avoids read-modify-write
 * races between the router processes of different threads.
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface PersistedBackendSession {
  sessionId: string;
  backendModel: string;
}

export interface PersistedRouterSession {
  id: string;
  cwd: string;
  modelId: string;
  thoughtLevel?: string;
  backendSessions: Record<string, PersistedBackendSession>;
  updatedAtMs: number;
}

const DEFAULT_PRUNE_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function sessionsDir(): string {
  return join(homedir(), ".model-router", "sessions");
}

function sessionPath(id: string): string {
  // Router sessions use `r-<uuid>`; encode defensively for ids persisted by
  // older router versions or supplied by a client on resume.
  return join(sessionsDir(), `${encodeURIComponent(id)}.json`);
}

export function loadPersistedSession(id: string): PersistedRouterSession | null {
  try {
    const raw = JSON.parse(readFileSync(sessionPath(id), "utf8")) as PersistedRouterSession;
    if (!raw || raw.id !== id || typeof raw.cwd !== "string" || typeof raw.modelId !== "string") return null;
    if (!raw.backendSessions || typeof raw.backendSessions !== "object") raw.backendSessions = {};
    return raw;
  } catch {
    return null;
  }
}

export function savePersistedSession(session: PersistedRouterSession): void {
  const path = sessionPath(session.id);
  const tmp = `${path}.${process.pid}.tmp`;
  mkdirSync(sessionsDir(), { recursive: true });
  writeFileSync(tmp, JSON.stringify(session));
  renameSync(tmp, path);
}

/** Drop sessions nobody resumed for a while so probe sessions don't pile up. */
export function prunePersistedSessions(maxAgeMs = DEFAULT_PRUNE_AGE_MS): void {
  let files: string[];
  try {
    files = readdirSync(sessionsDir());
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const path = join(sessionsDir(), file);
    try {
      if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
    } catch {
      // A concurrent router may have removed it already.
    }
  }
}
