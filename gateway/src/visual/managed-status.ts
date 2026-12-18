import type { AuthService } from "../auth/types.ts";
import type { ToolContext } from "../tools/types.ts";
import { NATIVE_EVIDENCE, VisualSessionManager, type VisualSessionView } from "./sessions.ts";

type Viewer = Pick<ToolContext, "db" | "config" | "principal">;
const unavailable = Object.freeze({ active: null, stage: "unavailable", recordedAt: null } as const);
export type ManagedStatus = typeof unavailable | Readonly<{
  active: null; stage: "launch_admitted"; recordedAt: number;
}>;

// The only supported open-session event sequence is opened, admission, then
// optionally worker_bound. Bound every event reference in NATIVE_EVIDENCE to
// the same indexed 3+1 rows. CASE refuses overflow before evaluating the joins;
// never discard a tail that might include revocation. Do not copy event bodies.
const history = `WITH visual_session_events AS MATERIALIZED (
    SELECT session_id, seq, created_at,
      CASE WHEN octet_length(kind) <= 32 THEN kind ELSE '' END AS kind,
      CASE WHEN octet_length(detail_json) = 2 THEN detail_json END AS detail_json
    FROM main.visual_session_events INDEXED BY visual_session_events_session
    WHERE session_id=? LIMIT 4
  )
  SELECT CASE WHEN (SELECT count(*) FROM visual_session_events) BETWEEN 2 AND 3
    AND EXISTS (SELECT 1 FROM visual_session_events WHERE seq=1)
    AND NOT EXISTS (SELECT 1 FROM visual_session_events WHERE kind IS NOT CASE seq
      WHEN 1 THEN 'session.opened' WHEN 2 THEN 'session.native_launch_admitted'
      WHEN 3 THEN 'session.worker_bound' END)
  THEN (
    SELECT e.created_at
    FROM (${NATIVE_EVIDENCE}) d
    JOIN visual_sessions s ON s.id=d.session_id
    JOIN visual_session_events e ON e.session_id=s.id AND e.seq=2
    WHERE d.session_id=? AND d.stage='admitted' AND s.status='open'
      AND s.closed_at IS NULL AND s.revoked_at IS NULL
      AND s.generation=? AND s.gateway_id=? AND s.owner_sub=?
      AND s.created_at=? AND s.expires_at=? AND s.expires_at > unixepoch('subsec') * 1000
      AND EXISTS (
        SELECT 1 FROM auth_bypass_tokens t
        WHERE t.token_hash=? AND t.revoked_at IS NULL AND typeof(t.label)='text'
          AND 'bypass:' || t.label = s.owner_sub AND t.scopes=?
          AND t.expires_at IS ? AND (t.expires_at IS NULL OR
            (typeof(t.expires_at)='integer' AND t.expires_at > unixepoch()))
      )
  ) END AS recordedAt`;

/**
 * Unregistered, in-process only. Admission precedes spawn; it never proves
 * liveness. Closed history is withheld: a later revoke need not be persisted.
 * Require this gateway's original successful open and a fresh bypass viewer.
 */
export async function readManagedStatus(
  manager: VisualSessionManager, opened: VisualSessionView, viewer: Viewer, auth: Pick<AuthService, "isPrincipalActive">,
): Promise<ManagedStatus> {
  try {
    const matches = () => VisualSessionManager.hasManagedOpen(manager, opened, viewer, auth);
    if (!matches() || !await auth.isPrincipalActive(viewer.principal, "bridge.write") ||
        !matches() || !await auth.isPrincipalActive(viewer.principal, "bridge.read")) return unavailable;
    // Pin claims after the awaits and reauthorize in the evidence snapshot:
    // revocation can land between the last isPrincipalActive and its continuation.
    const { db, config, principal } = viewer;
    const { tokenId, kind, sub, expiresAt } = principal;
    const scopes = [...principal.scopes];
    if (!tokenId || !VisualSessionManager.hasManagedOpen(manager, opened,
        { db, config, principal: { tokenId, kind, sub, expiresAt, scopes } }, auth)) return unavailable;
    const now = Date.now(), created = Date.parse(opened.created_at), expires = Date.parse(opened.expires_at);
    const until = Math.min(expires, expiresAt === undefined ? Infinity : expiresAt * 1000);
    if (!(created <= now && now < until)) return unavailable;
    const row = db.query(history).get(opened.id, now, opened.id, opened.generation, opened.gateway_id,
      sub, created, expires, tokenId, JSON.stringify(scopes), expiresAt ?? null) as { recordedAt: number | null } | null;
    const time = row?.recordedAt;
    if (typeof time !== "number" || !Number.isSafeInteger(time) || time < created || time > now || !matches()) {
      return unavailable;
    }
    // SQLite can wait synchronously. Recheck both the monotonic lease (above)
    // and wall deadlines before returning even a historical timestamp.
    const finished = Date.now();
    if (!(now <= finished && finished < until)) return unavailable;
    return Object.freeze({ active: null, stage: "launch_admitted", recordedAt: time });
  } catch {
    return unavailable;
  }
}
