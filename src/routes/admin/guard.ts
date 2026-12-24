import { timingSafeEqual } from "crypto";
import { Elysia } from "elysia";
import { withUser } from "../auth";

const ADMIN_TOKEN = process.env.ADMIN_TOKEN ?? "";

function tokenMatches(header: string | undefined): boolean {
  if (ADMIN_TOKEN.length < 16 || !header?.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice(7)), want = Buffer.from(ADMIN_TOKEN);
  return given.length === want.length && timingSafeEqual(given, want);
}

export class Unauthorized extends Error {
  status = 401;
  constructor() { super("unauthorized"); }
}

/**
 * Admin gate: an ADMIN session, or the bearer token (scripts). Exposes `actor`
 * so every action can be logged under a name. Each admin module must `.use` it.
 *
 * It lives in `derive`, which runs before the body is validated: a stranger
 * gets a 401 and learns nothing about what the endpoint expects.
 */
export const adminOnly = new Elysia({ name: "admin-only" })
  .use(withUser)
  .derive({ as: "scoped" }, ({ user, headers }) => {
    if (user?.role === "ADMIN") return { actor: user.email };
    if (tokenMatches(headers["authorization"])) return { actor: "token" };
    throw new Unauthorized();
  });
