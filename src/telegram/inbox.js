import express from "express";
import { timingSafeEqual } from "node:crypto";
import { journal, persist, runJob } from "../db/journal.js";

export function createInbox({ handle, authorized, failed, retryMs = 3000 }) {
  let worker;
  let timer;
  let stopped = false;

  async function drain() {
    while (!stopped) {
      const updates = journal().updates;
      const job = Object.values(updates).find(item => item.update && !item.failed);
      if (!job) return;
      if (job.retryAt > Date.now()) {
        timer = setTimeout(resume, job.retryAt - Date.now());
        return;
      }
      try {
        if (authorized(job.update.message)) await runJob(job, () => handle(job.update));
        updates[job.update.update_id] = { done: Date.now() };
      } catch (error) {
        job.attempts++;
        console.error("Telegram processing failed", { attempt: job.attempts });
        if (job.attempts >= 4) {
          job.failed = true;
          persist();
          if (failed) await failed(job.update).catch(() => {});
        } else {
          const delay = Math.max(retryMs * 2 ** (job.attempts - 1),
            Number(error?.parameters?.retry_after ?? 0) * 1000);
          job.retryAt = Date.now() + delay;
        }
      }
      persist();
    }
  }

  function resume() {
    if (stopped || worker) return;
    clearTimeout(timer);
    worker = drain().finally(() => { worker = null; });
  }

  function accept(update) {
    if (stopped) return 503;
    if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) return 400;
    const msg = update.message;
    if (!msg?.text || !authorized(msg)) return 200;
    if (typeof msg.text !== "string" || !Number.isSafeInteger(msg.message_id)) return 400;
    const { updates } = journal();
    if (updates[update.update_id]) return 200;
    for (const [id, job] of Object.entries(updates)) {
      if (job.done < Date.now() - 7 * 86400000) delete updates[id];
    }
    updates[update.update_id] = { update, attempts: 0, steps: {} };
    persist();
    setImmediate(resume);
    return 200;
  }

  return {
    accept, resume,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await worker;
    }
  };
}

export function mountWebhook(app, inbox, token) {
  const expected = Buffer.from(token);
  app.post("/telegram/webhook", (req, res, next) => {
    const header = Buffer.from(req.get("X-Telegram-Bot-Api-Secret-Token") ?? "");
    if (header.length !== expected.length || !timingSafeEqual(header, expected)) {
      return res.sendStatus(403);
    }
    next();
  }, express.json({ limit: "256kb" }), (req, res) => {
    res.sendStatus(inbox.accept(req.body));
  });
}
