import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import express from "express";
import { requireBearerToken } from "../auth/bearer.js";
import {
  createRateLimiter,
  rateLimitMiddleware
} from "../security/rateLimit.js";
import { executeTool } from "./tools.js";

function result(value) {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }]
  };
}

function createServer(version) {
  const server = new McpServer({ name: "heisenberg", version });
  const register = (name, description, inputSchema, handler) => {
    server.registerTool(name, { description, inputSchema }, async (args) => {
      try {
        return result(await handler(args));
      } catch (error) {
        return {
          isError: true,
          content: [{ type: "text", text: error.message }]
        };
      }
    });
  };

  register("get_current_menu", "Get this week's confirmed or active menu.", {}, () =>
    executeTool("get_current_menu")
  );
  register("get_dish_list", "Get the full master dish list.", {}, () =>
    executeTool("get_dish_list")
  );
  register(
    "add_dish",
    "Add a dish to the master list.",
    {
      name: z.string().min(1),
      category: z.enum(["carb_heavy", "chicken_main", "paneer_main", "sabzi", "dry_chicken"]),
      tags: z.array(z.string()).optional()
    },
    (args) => executeTool("add_dish", args)
  );
  register(
    "disable_dish",
    "Disable a dish by name or id.",
    { name_or_id: z.string().min(1) },
    (args) => executeTool("disable_dish", args)
  );
  register(
    "update_dish",
    "Rename, recategorise, retag, enable, or disable an existing dish.",
    {
      name_or_id: z.string().min(1),
      name: z.string().min(1).optional(),
      category: z.enum(["carb_heavy", "chicken_main", "paneer_main", "sabzi", "dry_chicken"]).optional(),
      tags: z.array(z.string()).optional(),
      active: z.boolean().optional()
    },
    (args) => executeTool("update_dish", args)
  );
  register(
    "update_preference",
    "Update a validated meal-planning preference. custom_rules use declarative formats: " +
      "never:<term>, max_category:<category>:<0-5>, require_main:<dish>, " +
      "not_on:<day>:<dish>, or pair:<dish>|<dish>.",
    { key: z.string().min(1), value: z.unknown() },
    (args) => executeTool("update_preference", args)
  );
  register("get_preferences", "Get all preferences.", {}, () =>
    executeTool("get_preferences")
  );
  register("regenerate_menu", "Generate a fresh menu for next week.", {}, () =>
    executeTool("regenerate_menu")
  );
  register(
    "confirm_menu",
    "Confirm the newest draft menu.",
    { menu_id: z.string().uuid().optional() },
    (args) => executeTool("confirm_menu", args)
  );
  register(
    "modify_menu_day",
    "Upsert, change, mark unavailable, or unschedule any weekday in the latest menu.",
    {
      menu_id: z.string().uuid().optional(),
      day: z.enum(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]),
      meal_status: z.enum(["planned", "dining_out", "skipped", "unscheduled"]).optional(),
      main_dish: z.string().optional(),
      side_chicken: z.string().nullable().optional(),
      prep_notes: z.string().optional(),
      cook_notes: z.string().optional(),
      request_id: z.string().min(1).max(200).optional()
    },
    (args) => executeTool("modify_menu_day", args, { source: "mcp", requestId: args.request_id })
  );
  register(
    "swap_menu_days",
    "Atomically swap complete day plans only when the user explicitly requests the swap.",
    {
      menu_id: z.string().uuid().optional(),
      first_day: z.enum(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]),
      second_day: z.enum(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]),
      request_id: z.string().min(1).max(200).optional()
    },
    (args) => executeTool("swap_menu_days", args, { source: "mcp", requestId: args.request_id })
  );
  register(
    "move_menu_day",
    "Move a complete day plan only when the user explicitly requests its destination.",
    {
      menu_id: z.string().uuid().optional(),
      from_day: z.enum(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]),
      to_day: z.enum(["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]),
      request_id: z.string().min(1).max(200).optional()
    },
    (args) => executeTool("move_menu_day", args, { source: "mcp", requestId: args.request_id })
  );
  register(
    "get_menu_history",
    "Get the most recent N weekly menus.",
    { weeks: z.number().int().min(1).max(52).default(4) },
    (args) => executeTool("get_menu_history", args)
  );
  register(
    "record_meal",
    "Record a household dinner that was explicitly reported as actually eaten. " +
      "Creates or updates the record for that date; never use for a suggestion or future plan.",
    {
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      scope: z.literal("household").default("household"),
      main_dish: z.string().min(1).nullable().optional(),
      side_chicken: z.string().min(1).nullable().optional(),
      notes: z.string().min(1).max(1000).nullable().optional()
    },
    (args) => executeTool("record_meal", args, { source: "mcp" })
  );
  register(
    "get_meal_history",
    "Get household meals that were actually eaten, newest first.",
    {
      scope: z.literal("household").default("household"),
      limit: z.number().int().min(1).max(100).default(30)
    },
    (args) => executeTool("get_meal_history", args, { source: "mcp" })
  );
  register(
    "forget_meal",
    "Delete an incorrect household meal-history record.",
    { meal_id: z.string().uuid() },
    (args) => executeTool("forget_meal", args, { source: "mcp" })
  );
  register(
    "remember_context",
    "Save durable free-form household context. MCP calls do not have a Telegram identity, so only household scope is available.",
    {
      scope: z.literal("household"),
      content: z.string().min(1).max(2000)
    },
    (args) => executeTool("remember_context", args, { source: "mcp" })
  );
  register(
    "search_context",
    "Search durable shared household context.",
    {
      query: z.string().max(1000).default(""),
      scope: z.literal("household").default("household"),
      limit: z.number().int().min(1).max(20).default(10)
    },
    (args) => executeTool("search_context", args, { source: "mcp" })
  );
  register(
    "forget_context",
    "Delete a shared household memory by id.",
    { memory_id: z.string().uuid() },
    (args) => executeTool("forget_context", args, { source: "mcp" })
  );
  return server;
}

export function mountMcpServer(app, version) {
  const bearerToken = process.env.MCP_BEARER_TOKEN;
  if (!bearerToken) {
    throw new Error("MCP_BEARER_TOKEN is required; refusing to start an unauthenticated MCP server.");
  }
  app.use("/mcp", requireBearerToken(bearerToken, "heisenberg-mcp"));
  app.use(
    "/mcp",
    rateLimitMiddleware(createRateLimiter({ bucket: "mcp", limit: 30, windowMs: 60_000 }))
  );
  app.use("/mcp", express.json({ limit: "32kb" }));
  app.post("/mcp", async (request, response) => {
    const server = createServer(version);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined
    });
    response.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response, request.body);
    } catch (error) {
      console.error("MCP request failed");
      if (!response.headersSent) {
        response.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null
        });
      }
    }
  });
  app.get("/mcp", (_request, response) => response.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed" },
    id: null
  }));
  app.delete("/mcp", (_request, response) => response.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed" },
    id: null
  }));
}
