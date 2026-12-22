import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export async function trigger(env, request = fetch, sleep = wait) {
  const { WEEKLY_HOST: host, WEEKLY_SECRET: secret } = env;
  if (!/^[a-z0-9-]+\.railway\.internal$/.test(host) || !secret || secret.length < 32) {
    throw new Error("Invalid weekly configuration");
  }
  const url = "http://" + host + ":8081/weekly" + (env.WEEKLY_CHECK === "1" ? "?check=1" : "");
  for (const delay of [0, 3000, 12000, 60000, 90000]) {
    if (delay) await sleep(delay);
    try {
      const response = await request(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(150_000),
        headers: { authorization: "Bearer " + secret }
      });
      if (response.ok) {
        const { status } = await response.json();
        if (["ready", "complete", "outside-window"].includes(status)) return status;
      } else {
        await response.body?.cancel();
        if ([401, 403].includes(response.status)) break;
      }
    } catch { /* Retry cold boots and transient transport errors. */ }
  }
  throw new Error("Weekly trigger failed");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const deadline = setTimeout(() => process.exit(1), 15 * 60_000);
  try {
    console.log("Weekly trigger", await trigger(process.env));
  } catch {
    console.error("Weekly trigger failed");
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
}
