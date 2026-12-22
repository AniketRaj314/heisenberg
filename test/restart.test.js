import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

test("MCP and API recover across cold starts, bad storage prevents boot", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "heisenberg-restart-"));
  const socket = createServer().listen(0, "127.0.0.1");
  await once(socket, "listening");
  const port = socket.address().port;
  socket.close();
  const base = "http://127.0.0.1:" + port;
  let child;
  t.after(async () => {
    child?.kill();
    await rm(dir, { recursive: true, force: true });
  });
  function boot() {
    child = spawn(process.execPath, ["index.js"], {
      env: { PATH: process.env.PATH, NODE_ENV: "development", DATA_DIR: dir,
        API_BEARER_TOKEN: "local", MCP_BEARER_TOKEN: "test", PORT: String(port),
        DOTENV_CONFIG_PATH: path.join(dir, "none") }
    });
    return once(child, "exit");
  }

  for (let i = 0; i < 2; i++) {
    const exiting = boot();
    await Promise.race([once(child.stdout, "data"), exiting]);
    assert.equal(child.exitCode, null);
    const client = new Client({ name: "cold-start-test", version: "1" });
    const url = new URL("/mcp", base);
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: "Bearer test" } }
    }));
    assert.ok((await client.listTools()).tools.some(tool => tool.name === "get_dish_list"));
    if (!i) {
      const result = await client.callTool({ name: "add_dish", arguments: { name: "Fixture", category: "sabzi" } });
      assert.ok(!result.isError);
    }
    const data = await client.callTool({ name: "get_dish_list", arguments: {} });
    assert.equal(JSON.parse(data.content[0].text).filter(item => item.name === "Fixture").length, 1);
    assert.equal((await fetch(base + "/api", { headers: { Authorization: "Bearer local" } })).status, 200);
    assert.equal((await fetch(url, { method: "POST" })).status, 401);
    assert.equal((await fetch(base + "/weekly", { method: "POST" })).status, 404);
    await client.close();
    child.kill("SIGTERM");
    assert.equal((await exiting)[0], 0);
  }
  const filename = path.join(dir, "menus.json");
  await writeFile(filename, "{");
  assert.equal((await boot())[0], 1);
  assert.equal(await readFile(filename, "utf8"), "{");
});
