// The HTTP application, without side effects (no port, no scheduler), so tests
// can drive it directly.
import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { db } from "./db";
import { auth } from "./routes/auth";
import { oauth } from "./routes/oauth";
import { me } from "./routes/me";
import { buy } from "./routes/buy";
import { topups } from "./routes/topups";
import { publicRaffles, raffles } from "./routes/raffles";
import { bingo } from "./routes/bingo";
import { chat, publicChat } from "./routes/chat";
import { live } from "./routes/live";
import { verify } from "./routes/verify";
import { community } from "./routes/community";
import { notifications } from "./routes/notifications";
import { mp } from "./routes/mp";
import { paypal } from "./routes/paypal";
import { nowpayments } from "./routes/nowpayments";
import { flow } from "./routes/flow";
import { admin } from "./routes/admin";
import { Unauthorized } from "./routes/admin/guard";
import { drawLoopAge } from "./scheduler";
import { connectionCount } from "./lib/liveRaffles";

const WEB_ORIGIN = process.env.WEB_ORIGIN || "http://localhost:4321";
const VERSION = (process.env.SOURCE_COMMIT || "dev").slice(0, 7);

export const app = new Elysia({ prefix: "/api" })
  // One JSON shape for every failure, and never a stack trace or a query in it.
  .onError(({ code, error, set, request }) => {
    if (error instanceof Unauthorized) { set.status = 401; return { error: "unauthorized" }; }
    if (code === "NOT_FOUND") { set.status = 404; return { error: "not_found" }; }
    if (code === "VALIDATION") { set.status = 422; return { error: "invalid_request" }; }
    if (code === "PARSE") { set.status = 400; return { error: "invalid_request" }; }
    console.error(`${request.method} ${new URL(request.url).pathname}`, error);
    set.status = 500;
    return { error: "internal" };
  })
  .onRequest(({ set }) => {
    set.headers["x-content-type-options"] = "nosniff";
    set.headers["referrer-policy"] = "strict-origin-when-cross-origin";
    set.headers["x-frame-options"] = "DENY";
  })
  .use(cors({ origin: WEB_ORIGIN, credentials: true, methods: ["GET", "POST", "PATCH", "DELETE"], allowedHeaders: ["content-type", "authorization"], exposeHeaders: [], maxAge: 600 }))
  .get("/health", async ({ set }) => {
    const dbOk = await db.$queryRaw`SELECT 1`.then(() => true, () => false);
    if (!dbOk) set.status = 503;
    return { ok: dbOk, service: "qori-api", version: VERSION, drawLoopAgeSec: drawLoopAge(), sockets: connectionCount() };
  })
  .use(publicRaffles)
  .use(publicChat)
  .use(auth)
  .use(oauth)
  .use(me)
  .use(buy)
  .use(topups)
  .use(raffles)
  .use(bingo)
  .use(chat)
  .use(live)
  .use(verify)
  .use(community)
  .use(notifications)
  .use(mp)
  .use(paypal)
  .use(nowpayments)
  .use(flow)
  .use(admin);

export type App = typeof app;
