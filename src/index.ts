import { app } from "./app";
import { db } from "./db";
import { startScheduler } from "./scheduler";

const PORT = Number(process.env.PORT ?? 3000);

app.listen(PORT);
console.log(`qori-api en http://localhost:${PORT}`);
const stopScheduler = startScheduler();

// Deploys send SIGTERM: finish the draw or payment in flight, then leave.
let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`${signal}: cerrando con orden`);
  const deadline = setTimeout(() => process.exit(1), 9_000);
  await stopScheduler();
  await app.stop();
  await db.$disconnect();
  clearTimeout(deadline);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// Log, don't die: one forgotten rejection must not take a live draw down.
process.on("unhandledRejection", (e) => console.error("promesa sin manejar", e));
