import { db } from "../db";

/** Record an admin action. Never blocks or fails the action itself. */
export function logAdmin(actor: string, action: string, target?: string | null, data?: unknown): void {
  void db.adminLog.create({ data: { actor, action, target: target ?? null, data: (data ?? undefined) as any } })
    .catch((e) => console.error("admin log", e));
}
