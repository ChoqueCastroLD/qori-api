// The realtime hub: every open tab holds one WebSocket. Site-wide events (a
// ticket sold, a draw starting) go to everyone; chat, reactions and the viewer
// count go only to the room of the raffle being watched.
//
// Single backend instance, so in-process state is enough. (SSE was buffered by
// the proxy chain, hence WebSocket.)

/** The underlying socket. Elysia wraps it in a NEW object for every event, so
 * the raw one is the only stable identity to key by. */
export interface RawSocket { send(data: string): unknown; close(code?: number, reason?: string): void; }

interface Client {
  /** Tells apart two visitors without an account. */
  id: number;
  userId: string | null; name: string | null;
  /** Not allowed to address others. */
  muted: boolean;
  room: string | null;
}
let nextId = 1;

const clients = new Map<RawSocket, Client>();
const rooms = new Map<string, Set<RawSocket>>();
const MAX_CLIENTS = 20_000;

export function addClient(raw: RawSocket, user: { id: string; nickname: string | null; canChat: boolean } | null): boolean {
  if (clients.size >= MAX_CLIENTS) return false;
  clients.set(raw, { id: nextId++, userId: user?.id ?? null, name: user?.nickname ?? null, muted: user?.canChat === false, room: null });
  return true;
}

function leaveRoom(raw: RawSocket): void {
  const c = clients.get(raw);
  if (!c?.room) return;
  const members = rooms.get(c.room);
  members?.delete(raw);
  if (members && members.size === 0) rooms.delete(c.room);
  else scheduleViewers(c.room);
  c.room = null;
}

export function removeClient(raw: RawSocket): void {
  leaveRoom(raw);
  clients.delete(raw);
}

export function joinRoom(raw: RawSocket, slug: string): void {
  const c = clients.get(raw);
  if (!c || c.room === slug) return;
  leaveRoom(raw);
  let members = rooms.get(slug);
  if (!members) rooms.set(slug, (members = new Set()));
  members.add(raw);
  c.room = slug;
  scheduleViewers(slug);
}

export const clientOf = (raw: RawSocket): Client | undefined => clients.get(raw);
export const roomSize = (slug: string): number => rooms.get(slug)?.size ?? 0;
export const connectionCount = (): number => clients.size;

function sendTo(targets: Iterable<RawSocket>, payload: unknown): void {
  const data = JSON.stringify(payload);
  for (const raw of targets) {
    try { raw.send(data); } catch { /* closing; close() will clean it up */ }
  }
}

const everyone = (payload: unknown) => sendTo(clients.keys(), payload);
const room = (slug: string, payload: unknown) => { const m = rooms.get(slug); if (m) sendTo(m, payload); };

// ------------------------------------------------------------- site-wide

/** A raffle's new sold count. */
export function publishSold(slug: string, sold: number, total: number): void {
  everyone({ slug, sold, total });
}
/** A raffle just started drawing: clients enter the live show. */
export function publishDrawStart(slug: string): void {
  everyone({ slug, draw: true });
}
/** Something about the raffle list changed (published, edited, cancelled). */
export function publishRafflesChanged(): void {
  everyone({ t: "raffles" });
}

// ------------------------------------------------------------- per room

export function publishChat(slug: string, message: unknown): void {
  room(slug, { t: "chat", slug, message });
}
export function publishChatDelete(slug: string, id: string): void {
  room(slug, { t: "chat-del", slug, id });
}
/** An emoji thrown into the hall, or at somebody. */
interface Thrown { emoji: string; userId: string | null; to: string | null; }
/** The first one goes at once. When a crowd holds the button down, the rest
 * travel together a few times a second, up to what a screen can show: one
 * message per emoji and person would be tens of thousands a second. */
const THROWN_EVERY_MS = 200, THROWN_MAX = 24;
const thrown = new Map<string, Thrown[]>();
export function publishReaction(slug: string, emoji: string, userId: string | null, to: string | null = null): void {
  const waiting = thrown.get(slug), one = { emoji, userId, to };
  if (!waiting) { thrown.set(slug, []); tellThrown(slug, [one]); }
  else if (waiting.length < THROWN_MAX) waiting.push(one);
}
function tellThrown(slug: string, list: Thrown[]): void {
  room(slug, { t: "reacts", slug, list });
  setTimeout(() => {
    const more = thrown.get(slug)!;
    if (!more.length) return void thrown.delete(slug);
    thrown.set(slug, []);
    tellThrown(slug, more);
  }, THROWN_EVERY_MS).unref?.();
}
/** How the hall is guessing the next letter of a bingo, and how it went. */
export function publishGuesses(slug: string, g: { ball: number; votes: Record<string, number> }): void {
  room(slug, { t: "guesses", slug, ...g });
}
export function publishGuessed(slug: string, g: { ball: number; right: number; total: number; users: string[]; top: unknown[] }): void {
  room(slug, { t: "guessed", slug, ...g });
}

// Viewer counts change on every join/leave: coalesce to one message per second.
const pendingViewers = new Set<string>();
function scheduleViewers(slug: string): void {
  if (pendingViewers.has(slug)) return;
  pendingViewers.add(slug);
  setTimeout(() => {
    pendingViewers.delete(slug);
    room(slug, { t: "viewers", slug, count: roomSize(slug) });
  }, 1000);
}
