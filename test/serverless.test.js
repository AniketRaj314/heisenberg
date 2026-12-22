import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, readdir, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { once as event } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import express from "express";
import { createInbox, mountWebhook } from "../src/telegram/inbox.js";
import { journal, once, persist, sendOnce } from "../src/db/journal.js";
import { trigger } from "../weekly/trigger.js";
import { validateRuntimeConfig } from "../src/config.js";
import { normalizeGeneratedMenu } from "../src/domain/menu.js";
import { createRateLimiter } from "../src/security/rateLimit.js";

const dir = await mkdtemp(path.join(os.tmpdir(), "heisenberg-ops-"));
process.env.DATA_DIR = dir;
const store = await import("../src/db/store.js");
const { seedStore } = await import("../src/db/seed.js");
const { createScheduler, getCatchUpWeekStart, schedulerApp } = await import("../src/scheduler/cron.js");
const { startTelegramBot, getTelegramBot } = await import("../src/telegram/bot.js");
await store.initStore();
after(() => rm(dir, { recursive: true, force: true }));

async function serve(t, app) {
  const server = app.listen(0, "127.0.0.1");
  await event(server, "listening");
  t.after(() => server.close());
  return "http://127.0.0.1:" + server.address().port;
}
async function until(fn) {
  for (let i = 0; i < 150; i++) {
    if (fn()) return;
    await delay(10);
  }
  assert.fail("Condition not satisfied");
}

const token = "a".repeat(64);
const msg = { text: "/help", message_id: 3, chat: { id: -9, type: "group" }, from: { id: 7 },
  entities: [{ type: "bot_command", offset: 0, length: 5 }] };
const update = { update_id: 123, message: msg };

test("real Telegraf middleware enforces authorization, header and durable deduplication", async t => {
  Object.assign(process.env, { TELEGRAM_MODE: "webhook", TELEGRAM_BOT_TOKEN: "test",
    TELEGRAM_ALLOWED_USER_IDS: "7", TELEGRAM_CHAT_ID: "-9" });
  const inbox = startTelegramBot();
  const bot = getTelegramBot();
  bot.botInfo = { id: 42, username: "testbot" };
  let sent = 0;
  bot.telegram.sendMessage = async () => { sent++; return { message_id: 5 }; };
  const app = express();
  mountWebhook(app, inbox, token);
  const url = await serve(t, app);
  const post = (body, secret = token) => fetch(url + "/telegram/webhook", {
    method: "POST", headers: { "Content-Type": "application/json",
      "X-Telegram-Bot-Api-Secret-Token": secret }, body: JSON.stringify(body)
  }).then(r => r.status);
  assert.equal(await post(update, ""), 403);
  assert.equal(await post(update, "b".repeat(64)), 403);
  assert.equal(await post({}), 400);
  for (const bad of [{ from: { id: 8 } }, { chat: { id: -10 } }]) {
    assert.equal(await post({ ...update, message: { ...msg, ...bad } }), 200);
    assert.equal(journal().updates[123], undefined);
  }
  await Promise.all(Array.from({ length: 6 }, () => post(update)));
  await until(() => journal().updates[123]?.done);
  await inbox.stop();
  await store.initStore();
  assert.ok(journal().updates[123].done);
  assert.equal(sent, 1);
});

test("hard process exit after a mutation and reply resumes without repeating either", async () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import {createInbox} from "./src/telegram/inbox.js";
    import {initStore,addDish} from "./src/db/store.js";
    import {once,sendOnce} from "./src/db/journal.js";
    await initStore();
    createInbox({authorized:()=>true,handle:async()=>{
      await once("dish",()=>addDish({name:"Saved",category:"sabzi"}));
      await sendOnce(()=>({message_id:2}));
      process.exit(77);
    }}).accept(${JSON.stringify({ ...update, update_id: 124 })});
  `], { timeout: 5000 });
  assert.equal(child.status, 77);
  await store.initStore();
  let repeated = 0;
  const inbox = createInbox({ authorized: () => true, handle: async () => {
    await once("dish", () => repeated++);
    await sendOnce(() => repeated++);
  } });
  inbox.resume();
  await until(() => journal().updates[124]?.done);
  assert.equal(repeated, 0);
  assert.equal((await store.getDishes()).length, 1);
  await inbox.stop();
});

test("writes recover after a crash between journal commit and data replacement", async () => {
  journal().write = { name: "dishes", data: { dishes: await store.getDishes() } };
  persist();
  await writeFile(path.join(dir, "dishes.json"), '{"dishes":[]}');
  await store.initStore();
  assert.equal(journal().write, undefined);
  assert.equal((await store.getDishes()).length, 1);
  const before = await stat(path.join(dir, "dishes.json"));
  await store.initStore();
  await seedStore();
  assert.equal((await stat(path.join(dir, "dishes.json"))).mtimeMs, before.mtimeMs);
  const limit = () => createRateLimiter({ bucket: "test", windowMs: 60000, limit: 1 });
  assert.ok(limit().consume("me").allowed);
  await store.initStore();
  assert.ok(!limit().consume("me").allowed);
});

test("FIFO worker accepts new messages during long processing and retries the head first", async () => {
  const order = [];
  const box = createInbox({ authorized: () => true, retryMs: 1, handle: async u => {
    order.push(u.update_id);
    await delay(10);
    if (order.length === 1) throw new Error("transient");
  } });
  for (const id of [151, 151, 152]) assert.equal(box.accept({ ...update, update_id: id }), 200);
  await until(() => journal().updates[152]?.done);
  assert.deepEqual(order, [151, 151, 152]);
  await box.stop();
});

test("Friday IST boundary, UTC rollover and Tuesday cutoff", async () => {
  const target = s => getCatchUpWeekStart(new Date(s + "Z"), "Asia/Kolkata");
  assert.equal(target("2027-01-01T12:29:59"), null);
  for (const time of ["2027-01-01T12:30", "2027-01-03T18:30", "2027-01-05T18:29"]) {
    assert.equal(target(time), "2027-01-04");
  }
  assert.equal(target("2027-01-05T18:30"), null);
});

test("random chicken main loses its side without altering original or other days", () => {
  const menu = { days: ["Chicken", "Other"].map(main_dish =>
    ({ slot_type: "random", main_dish, side_chicken: "Side" })) };
  const result = normalizeGeneratedMenu(menu, [{ name: "Chicken", category: "chicken_main" }]);
  assert.deepEqual(result.days.map(d => d.side_chicken), [null, "Side"]);
  assert.equal(menu.days[0].side_chicken, "Side");
});

test("missed Friday recovers on Monday, saves once and retries only notification", async () => {
  let now = new Date("2027-01-04T05:00Z");
  let generated = 0, sent = 0, existing;
  const options = {
    now: () => now, lookup: async () => existing,
    generate: async () => {
      if (++generated === 1) throw new Error("transient");
      existing = { id: "one" };
      return existing;
    },
    notify: async () => { if (++sent === 1) throw new Error("retry"); }
  };
  const scheduler = createScheduler(options);
  await Promise.all([scheduler.run(), scheduler.run()]);
  assert.equal(generated, 1);
  now = new Date("2027-01-04T05:02Z");
  assert.equal(await scheduler.run(), "failed");
  await store.initStore();
  now = new Date("2027-01-04T06:00Z");
  const next = createScheduler(options);
  assert.equal(await next.run(), "complete");
  assert.equal(await next.run(), "complete");
  assert.equal(generated, 2);
  assert.equal(sent, 2);
  const saved = JSON.parse(gunzipSync(await readFile(path.join(dir, "snapshots/2027-01-04.json.gz"))));
  assert.equal(Object.keys(saved).length, 6);
  assert.equal(saved["dishes.json"].dishes.length, 1);
  for (const day of [11, 18, 25, 31]) await store.weeklySnapshot("2027-01-" + day);
  assert.equal((await readdir(path.join(dir, "snapshots"))).length, 4);
});

test("existing manual draft suppresses automatic generation and announcement", async () => {
  let calls = 0;
  const scheduler = createScheduler({
    now: () => new Date("2027-01-08T12:30Z"), lookup: async () => ({ id: "manual" }),
    generate: () => calls++, notify: () => calls++
  });
  assert.equal(await scheduler.run(), "complete");
  assert.equal(calls, 0);
});

test("private endpoint rejects unauthorized requests, trigger retries 502 and exits", async t => {
  let runs = 0;
  const app = schedulerApp({ run: () => { runs++; return "complete"; } }, token);
  const url = await serve(t, app);
  assert.equal((await fetch(url + "/weekly", { method: "POST" })).status, 401);
  let calls = 0;
  const mock = (target, opts) => {
    if (++calls === 1) return new Response("", { status: 502 });
    return fetch(url + new URL(target).pathname, opts);
  };
  assert.equal(await trigger({ WEEKLY_HOST: "app.railway.internal", WEEKLY_SECRET: token }, mock, async () => {}), "complete");
  assert.equal(runs, 1);
  assert.equal(calls, 2);
  assert.throws(() => validateRuntimeConfig({ TELEGRAM_MODE: "webhook", SCHEDULER_MODE: "external" }));
});

test("real weekly generation shares a week lock with manual calls, with one save and one notice", async () => {
  const { generateMenu } = await import("../src/scheduler/generator.js");
  const weekStart = "2027-01-18";
  const slots = [
    ["Monday", "chicken_main", "Chicken A", null],
    ["Tuesday", "carb_heavy", "Pasta", "Side A"],
    ["Thursday", "paneer_main", "Paneer", "Side B"],
    ["Friday", "sabzi", "Vegetables", "Side A"],
    ["Saturday", "random", "Chicken B", "Side B"]
  ];
  for (const [, slot, name] of slots) await store.addDish({ name, category: slot === "random" ? "chicken_main" : slot });
  for (const name of ["Side A", "Side B"]) await store.addDish({ name, category: "dry_chicken" });
  let calls = 0, notifications = 0;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  async function completionFn() {
    calls++;
    await blocked;
    return {
      week_start: weekStart,
      days: slots.map(([day, slot_type, main_dish, side_chicken]) =>
        ({ day, slot_type, main_dish, side_chicken, prep_notes: "", cook_notes: "" }))
    };
  }
  const scheduler = createScheduler({
    now: () => new Date("2027-01-15T12:30Z"),
    generate: options => generateMenu({ ...options, completionFn }),
    notify: async () => { notifications++; }
  });
  const first = scheduler.run();
  await until(() => calls === 1);
  const second = scheduler.run();
  const manual = generateMenu({ weekStart, completionFn });
  release();
  const result = await manual;
  assert.equal(await first, "complete");
  assert.equal(await second, "complete");
  assert.equal(result.days.at(-1).side_chicken, null);
  await store.initStore();
  assert.equal((await store.getMenuForWeek(weekStart)).id, result.id);
  assert.equal((await store.getMenus()).length, 1);
  assert.equal(calls, 1);
  assert.equal(notifications, 1);
});

test("production cannot silently create a replacement volume", async () => {
  const missing = path.join(dir, "missing");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { initStore } from "./src/db/store.js";
    await initStore();
  `], { env: { NODE_ENV: "production", DATA_DIR: missing,
    RAILWAY_VOLUME_MOUNT_PATH: missing, RAILWAY_PROJECT_ID: "test" } });
  assert.equal(child.status, 1);
  await assert.rejects(stat(missing), { code: "ENOENT" });
});
