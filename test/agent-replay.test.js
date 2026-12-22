import { Telegram } from "telegraf";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";

test("agent resumes after a failed reply with one tool mutation and conversation", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heisenberg-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  Object.assign(process.env, { DATA_DIR: dir, OPENAI_API_KEY: "fixture", TELEGRAM_MODE: "webhook",
    TELEGRAM_CHAT_ID: "-9", TELEGRAM_ALLOWED_USER_IDS: "7", TELEGRAM_BOT_TOKEN: "fixture" });
  const store = await import("../src/db/store.js");
  const { getTelegramBot, startTelegramBot } = await import("../src/telegram/bot.js");
  const { journal } = await import("../src/db/journal.js");
  await store.initStore();
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const message = ++calls === 1 ? {
      role: "assistant", content: null, tool_calls: [{
        type: "function", id: "test", function: { name: "add_dish", arguments: JSON.stringify({ name: "Fixture", category: "sabzi" }) }
      }]
    } : { role: "assistant", content: "Saved" };
    return Response.json({ choices: [{ message }] });
  });
  const box = startTelegramBot();
  const bot = getTelegramBot();
  bot.botInfo = { id: 42, username: "testbot" };
  bot.telegram.sendChatAction = async () => true;
  bot.telegram.sendMessage = async () => { throw new Error("temporary"); };
  const update = { update_id: 91, message: { chat: { id: -9 }, from: { id: 7 },
    message_id: 4, text: "@testbot add a dish", entities: [{ type: "mention", offset: 0, length: 8 }] } };
  box.accept(update);
  await new Promise(resolve => setImmediate(resolve));
  await box.stop();
  assert.equal(journal().updates[91].attempts, 1);
  await store.initStore();
  journal().updates[91].retryAt = 0;
  let replies = 0;
  t.mock.method(Telegram.prototype, "getMe", async () => bot.botInfo);
  const next = startTelegramBot();
  const nextBot = getTelegramBot();
  nextBot.botInfo = bot.botInfo;
  nextBot.telegram.sendChatAction = async () => true;
  nextBot.telegram.sendMessage = async () => { replies++; return { message_id: 6 }; };
  await next.stop();
  assert.equal(calls, 2);
  assert.equal(replies, 1);
  assert.equal((await store.getDishes()).length, 1);
  assert.equal((await store.getConversationHistory()).length, 1);
  assert.ok(journal().updates[91].done);
});
