import { mkdirSync, readFileSync, readdirSync, unlinkSync, existsSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { atomicWrite } from "./journal.js";

export function snapshot(dir, files, week) {
  const folder = path.join(dir, "snapshots");
  const file = path.join(folder, week + ".json.gz");
  if (existsSync(file)) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const entries = Object.values(files).map(source =>
    [path.basename(source), JSON.parse(readFileSync(source, "utf8"))]
  );
  atomicWrite(file, gzipSync(JSON.stringify(Object.fromEntries(entries))));
  const saved = readdirSync(folder).filter(name => /^\d{4}-\d\d-\d\d\.json\.gz$/.test(name));
  for (const old of saved.sort().slice(0, -4)) unlinkSync(path.join(folder, old));
}
