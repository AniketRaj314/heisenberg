import "dotenv/config";
import express from "express";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { requireBearerToken } from "./src/auth/bearer.js";
import { validateRuntimeConfig } from "./src/config.js";
import { initStore } from "./src/db/store.js";
import { seedStore } from "./src/db/seed.js";
import { createHealthSnapshot } from "./src/health.js";
import { mountMcpServer } from "./src/mcp/server.js";
import { mountWebhook } from "./src/telegram/inbox.js";
import { createScheduler, schedulerApp } from "./src/scheduler/cron.js";
import { startTelegramBot, stopTelegramBot } from "./src/telegram/bot.js";

validateRuntimeConfig();
const startedAt = new Date();
const packageMetadata = JSON.parse(
  await readFile(new URL("./package.json", import.meta.url), "utf8")
);
const components = {
  http: "starting",
  storage: "starting",
  mcp: "starting",
  telegram: "starting",
  scheduler: "starting"
};
try {
  await initStore();
  if (!process.env.RAILWAY_PROJECT_ID) await seedStore();
} catch {
  console.error("Storage unavailable. Check the mount, journal and data files.");
  process.exit(1);
}
components.storage = "healthy";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apiBearerToken = process.env.API_BEARER_TOKEN;
if (!apiBearerToken) {
  throw new Error("API_BEARER_TOKEN is required; refusing to start an unauthenticated API.");
}

const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((_request, response, next) => {
  response.set({
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'self'; img-src 'self' data:; style-src 'self'; " +
      "script-src 'self'; connect-src 'self'; base-uri 'none'; " +
      "frame-ancestors 'none'; form-action 'none'",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer"
  });
  next();
});
app.use(express.static(path.join(__dirname, "public"), {
  index: false,
  maxAge: process.env.NODE_ENV === "production" ? "1h" : 0
}));
app.get("/", (_request, response) =>
  response.sendFile(path.join(__dirname, "public", "index.html"))
);
app.get("/health", (_request, response) =>
  response.json(
    createHealthSnapshot({
      version: packageMetadata.version,
      startedAt,
      components
    })
  )
);
app.use(["/mcp", "/api", "/telegram/webhook"], (_req, res, next) => {
  res.once("finish", () => {
    if (res.statusCode < 300 && inbox) void scheduler.run();
  });
  next();
});
mountMcpServer(app, packageMetadata.version);
components.mcp = "healthy";
app.use("/api", requireBearerToken(apiBearerToken, "heisenberg-api"));
app.get("/api", (_request, response) => {
  response.json({
    name: "Heisenberg",
    version: packageMetadata.version,
    status: "ok",
    message: "The cook is in."
  });
});

const scheduler = createScheduler();
const inbox = startTelegramBot({
  onStatusChange(status) {
    components.telegram = status;
  }
});
if (!inbox) components.telegram = "disabled";
if (process.env.TELEGRAM_MODE === "webhook") {
  mountWebhook(app, inbox, process.env.TELEGRAM_WEBHOOK_SECRET);
}
app.use((error, _req, res, _next) => {
  res.sendStatus(error.status === 413 ? 413 : error.status === 400 ? 400 : 500);
});
const internal = process.env.WEEKLY_SECRET
  ? schedulerApp(scheduler, process.env.WEEKLY_SECRET).listen(8081, "::")
  : null;
const port = Number(process.env.PORT || 3000);
const httpServer = app.listen(port, () => {
  components.http = "healthy";
  console.log("Heisenberg API and MCP server listening.");
});

async function shutdown(signal) {
  if (components.http === "stopping") return;
  components.http = "stopping";
  components.telegram = inbox ? "stopping" : "disabled";
  components.scheduler = "stopping";
  const close = server => server && new Promise(resolve => server.close(resolve));
  const deadline = setTimeout(() => process.exit(1), 25_000).unref();
  stopTelegramBot(signal);
  await Promise.all([close(httpServer), close(internal), inbox?.stop(), scheduler.stop()]);
  clearTimeout(deadline);
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
if (inbox) {
  scheduler.start(process.env.SCHEDULER_MODE === "external");
  components.scheduler = "healthy";
} else components.scheduler = "disabled";
