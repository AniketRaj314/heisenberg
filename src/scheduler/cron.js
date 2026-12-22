import cron from "node-cron";
import express from "express";
import { requireBearerToken } from "../auth/bearer.js";
import { getMenuForWeek, weeklySnapshot } from "../db/store.js";
import { journal, once, persist, runJob } from "../db/journal.js";
import { generateMenu, getMonday, getTimeZone } from "./generator.js";
import { sendMenuToTelegram } from "../telegram/bot.js";

export function getCatchUpWeekStart(now = new Date(), timeZone = getTimeZone()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, weekday: "short", hour: "2-digit", hourCycle: "h23"
    }).formatToParts(now).map(part => [part.type, part.value])
  );
  if (parts.weekday === "Fri" && Number(parts.hour) < 18) return null;
  if (["Wed", "Thu"].includes(parts.weekday)) return null;
  return getMonday(["Mon", "Tue"].includes(parts.weekday) ? -1 : 0, now, timeZone);
}

export function createScheduler({
  generate = generateMenu, notify = sendMenuToTelegram, lookup = getMenuForWeek,
  backup = weeklySnapshot, now = () => new Date()
} = {}) {
  let active;
  let stopped = false;

  async function perform(week, job) {
    try {
      await backup(week);
      await runJob(job, async () => {
        const existing = await lookup(week);
        if (!existing) {
          job.status = "generating";
          persist();
          await once("generate", () => generate({ weekStart: week, scheduled: true }));
        }
        // Only our own draft needs a notification. A manual draft suppresses
        // automatic generation, even when it replaced ours during recovery.
        const draft = job.steps["/generate"]?.value ?? job.steps["/generate/save"]?.value;
        const menu = existing ?? draft;
        if (draft && menu.id === draft.id) {
          job.status = "notifying";
          persist();
          await once("notify", () => notify(menu));
        }
      });
      Object.assign(job, { status: "complete", steps: {} });
      persist();
      return "complete";
    } catch {
      job.failures++;
      job.retryAt = now().getTime() + (job.failures === 1 ? 60_000 : 30 * 60_000);
      job.status = "failed";
      persist();
      console.error("Weekly menu job failed", { week, failures: job.failures });
      return "failed";
    }
  }

  function run() {
    if (active) return active;
    const week = getCatchUpWeekStart(now());
    if (stopped || !week) return Promise.resolve("outside-window");
    const jobs = journal().weeks;
    for (const old of Object.keys(jobs)) if (old < week) delete jobs[old];
    const job = jobs[week] ??= { steps: {}, failures: 0, status: "pending" };
    if (job.status === "complete") return Promise.resolve(job.status);
    if (job.failures >= 4 || job.retryAt > now().getTime()) return Promise.resolve("failed");
    active = perform(week, job).finally(() => { active = null; });
    return active;
  }

  let task;
  return {
    run,
    start(external) {
      if (!external) task = cron.schedule("0 18 * * 5", () => run(), { timezone: getTimeZone() });
      void run();
    },
    async stop() {
      stopped = true;
      task?.stop();
      await active;
    }
  };
}

// Bind a separate, unpublished port. Railway's public proxy routes to PORT only.
export function schedulerApp(scheduler, token) {
  const app = express();
  app.disable("x-powered-by");
  app.post("/weekly", requireBearerToken(token, "weekly"), async (req, res) => {
    if (req.query.check === "1") return res.json({ status: "ready" });
    const status = await scheduler.run();
    res.status(status === "failed" ? 503 : 200).json({ status });
  });
  return app;
}
