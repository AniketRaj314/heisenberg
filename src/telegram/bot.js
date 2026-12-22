import { once, sendOnce } from "../db/journal.js";
import { createInbox } from "./inbox.js";
import { Context, Input, Telegraf } from "telegraf";
import {
  confirmMenu,
  getDataFiles,
  getDishes,
  getRelevantMenu
} from "../db/store.js";
import { executeTool } from "../mcp/tools.js";
import {
  formatMenuGenerationFailure,
  generateMenu,
  getMonday
} from "../scheduler/generator.js";
import { normalizeTelegramSender, runAgent } from "./agent.js";
import { formatAgentResponse, formatDishes, formatMenu } from "./format.js";
import { createRateLimiter } from "../security/rateLimit.js";

let bot;
let polling = false;
const messageLimiter = createRateLimiter({ bucket: "telegram", limit: 20, windowMs: 5 * 60_000 });

function allowedUser(ctx) {
  const configured = (process.env.TELEGRAM_ALLOWED_USER_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return !configured.length || configured.includes(String(ctx.from?.id));
}

function allowedChat(ctx) {
  return (
    String(ctx.chat?.id) === String(process.env.TELEGRAM_CHAT_ID) &&
    allowedUser(ctx)
  );
}

function linkedReplyOptions(ctx, options = {}) {
  const messageId = ctx.message?.message_id;
  if (!messageId) return options;
  return {
    ...options,
    reply_parameters: {
      allow_sending_without_reply: true,
      ...options.reply_parameters,
      message_id: messageId
    }
  };
}

async function replyToMessage(ctx, text, options = {}) {
  return sendOnce(() => ctx.reply(text, linkedReplyOptions(ctx, options)));
}

async function sendLongMessage(ctx, text, options = {}) {
  const chunks = text.match(/[\s\S]{1,3900}/g) ?? [text];
  for (const chunk of chunks) await replyToMessage(ctx, chunk, options);
}

async function sendAgentResponse(ctx, text) {
  const chunks = text.match(/[\s\S]{1,3400}(?=\n|$)|[\s\S]{1,3400}/g) ?? [text];
  for (const chunk of chunks) {
    await replyToMessage(ctx, formatAgentResponse(chunk), { parse_mode: "HTML" });
  }
}

export function shouldRespondToMessage(message, botInfo) {
  const text = message?.text ?? "";
  if (text.startsWith("/")) return true;
  if (message?.reply_to_message?.from?.id === botInfo?.id) return true;
  const username = botInfo?.username?.toLowerCase();
  return (message?.entities ?? []).some((entity) => {
    if (entity.type === "text_mention") return entity.user?.id === botInfo?.id;
    if (entity.type !== "mention" || !username) return false;
    return text
      .slice(entity.offset, entity.offset + entity.length)
      .toLowerCase() === `@${username}`;
  });
}

function removeBotMention(text, username) {
  if (!username) return text.trim();
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`@${escaped}`, "gi"), "").trim();
}

export function getTelegramBot() {
  return bot;
}

export async function sendMenuToTelegram(menu) {
  if (!bot || !process.env.TELEGRAM_CHAT_ID) throw new Error("Telegram unavailable");
  for (const chunk of formatMenu(menu).match(/[\s\S]{1,3900}(?=\n|$)|[\s\S]{1,3900}/g)) {
    await sendOnce(() => bot.telegram.sendMessage(process.env.TELEGRAM_CHAT_ID, chunk, {
      parse_mode: "Markdown"
    }));
  }
}

export function launchTelegramBotInBackground(
  botInstance,
  onStatusChange = () => {}
) {
  void botInstance
    .launch({}, () => {
      onStatusChange("healthy");
      console.log("Heisenberg Telegram bot started.");
    })
    .catch((error) => {
      onStatusChange("failed");
      console.error("Telegram bot failed to start");
    });
  return botInstance;
}

export function startTelegramBot({ onStatusChange = () => {} } = {}) {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) {
    console.warn("Telegram is disabled: TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is missing.");
    return null;
  }

  bot = new Telegraf(process.env.TELEGRAM_BOT_TOKEN);
  bot.use(async (ctx, next) => {
    if (!allowedChat(ctx)) return;
    return next();
  });

  bot.command("menu", async (ctx) => {
    const menu = await getRelevantMenu(getMonday(-1));
    await sendLongMessage(ctx, formatMenu(menu), { parse_mode: "Markdown" });
  });

  bot.command("generate", async (ctx) => {
    await replyToMessage(ctx, "Cooking up next week's draft…");
    const result = await once("manual", async () => {
      try { return { menu: await generateMenu() }; }
      catch (error) { return { error: formatMenuGenerationFailure(error) }; }
    });
    if (result.error) return replyToMessage(ctx, result.error);
    await sendLongMessage(ctx, formatMenu(result.menu), { parse_mode: "Markdown" });
    await replyToMessage(ctx, "Reply with changes, or use /confirm when it looks right.");
  });

  bot.command("confirm", async (ctx) => {
    const menu = await once("confirm", () => confirmMenu());
    await replyToMessage(ctx, `✅ Menu for ${menu.week_start} is now active.`);
  });

  bot.command("dishes", async (ctx) => {
    await sendLongMessage(ctx, formatDishes(await getDishes()), {
      parse_mode: "Markdown"
    });
  });

  bot.command("meals", async (ctx) => {
    const actor = normalizeTelegramSender(ctx.from);
    const meals = await executeTool(
      "get_meal_history",
      { scope: "all", limit: 14 },
      { actor, source: "telegram-command" }
    );
    if (!meals.length) {
      await replyToMessage(ctx, "No actual meals have been logged yet.");
      return;
    }
    const text = meals
      .map((meal) => {
        const scope = meal.scope === "household" ? "household" : "personal";
        const dishes = [
          meal.main_dish && `main: ${meal.main_dish}`,
          meal.side_chicken && `chicken side: ${meal.side_chicken}`
        ].filter(Boolean);
        return `${meal.date} · ${scope}\n${dishes.join("\n")}`;
      })
      .join("\n\n");
    await sendLongMessage(ctx, text);
  });

  bot.command("backup", async (ctx) => {
    const files = getDataFiles();
    for (const name of ["dishes", "menus", "preferences", "mealHistory"]) {
      await sendOnce(() => ctx.replyWithDocument(Input.fromLocalFile(files[name]), {
        ...linkedReplyOptions(ctx),
        caption: name === "mealHistory" ? "meal_history.json" : `${name}.json`
      }));
    }
  });

  bot.command("memory", async (ctx) => {
    const actor = normalizeTelegramSender(ctx.from);
    const memories = await executeTool(
      "search_context",
      { scope: "all", limit: 20 },
      { actor, source: "telegram-command" }
    );
    if (!memories.length) {
      await replyToMessage(ctx, "I don’t have any durable memories for you yet.");
      return;
    }
    const text = memories
      .map((memory) => {
        const scope = memory.scope === "household" ? "household" : "personal";
        return `[${scope}] ${memory.content}\nID: ${memory.id}`;
      })
      .join("\n\n");
    await sendLongMessage(ctx, text);
  });

  bot.command("forget", async (ctx) => {
    const memoryId = ctx.message.text.trim().split(/\s+/)[1];
    if (!memoryId) {
      await replyToMessage(ctx, "Usage: /forget <memory-id>\nUse /memory to find the ID.");
      return;
    }
    const actor = normalizeTelegramSender(ctx.from);
    const removed = await once("forget", () => executeTool(
      "forget_context",
      { memory_id: memoryId },
      { actor, source: "telegram-command" }
    ));
    await replyToMessage(ctx, `Forgot: ${removed.content}`);
  });

  bot.command("help", async (ctx) => {
    await replyToMessage(
      ctx,
      [
        "Heisenberg commands:",
        "/menu - show the current menu",
        "/generate - generate next week's draft",
        "/confirm - make the newest draft active",
        "/dishes - list all dishes by category",
        "/meals - show recently logged meals that were actually eaten",
        "/memory - list shared and personal durable memories",
        "/forget <memory-id> - delete an accessible memory",
        "/backup - download the important JSON data files",
        "/help - show this help",
        "",
        "You can also message me naturally to change menus, dishes, preferences, memories, or actual meal history."
      ].join("\n")
    );
  });

  bot.on("text", async (ctx) => {
    if (ctx.message.text.startsWith("/")) return;
    if (!shouldRespondToMessage(ctx.message, ctx.botInfo)) return;
    const rate = await once("rate", () => messageLimiter.consume(String(ctx.from?.id ?? ctx.chat.id)));
    if (!rate.allowed) {
      const minutes = Math.max(1, Math.ceil(rate.retryAfterMs / 60_000));
      await replyToMessage(
        ctx,
        `Slow down, chef - try again in about ${minutes} minute(s).`
      );
      return;
    }
    await ctx.sendChatAction("typing").catch(() => {});
    const userMessage =
      removeBotMention(ctx.message.text, ctx.botInfo?.username) || "Hello";
    const response = await once("agent", () => runAgent(userMessage, ctx.from));
    await sendAgentResponse(ctx, response);
  });

  const inbox = createInbox({
    authorized: allowedChat,
    async handle(update) {
      bot.botInfo ??= await bot.telegram.getMe();
      const ctx = new Context(update, bot.telegram, bot.botInfo);
      await bot.middleware()(ctx, async () => {});
    },
    async failed(update) {
      if (allowedChat(update.message)) {
        await bot.telegram.sendMessage(update.message.chat.id,
          "I couldn't finish that request. Please check the result before retrying.",
          linkedReplyOptions(update));
      }
    }
  });
  polling = process.env.TELEGRAM_MODE !== "webhook";
  if (polling) {
    // Let Telegraf advance the polling offset only after durable acceptance.
    bot.handleUpdate = async update => {
      if (inbox.accept(update) !== 200) throw new Error("Update unavailable");
    };
    launchTelegramBotInBackground(bot, onStatusChange);
  } else onStatusChange("healthy");
  inbox.resume();
  return inbox;
}

export function stopTelegramBot(signal) {
  if (polling && bot?.polling) bot.stop(signal);
}
