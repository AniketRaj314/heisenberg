import { AsyncLocalStorage } from "node:async_hooks";
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

// One volume, one process. Small synchronous commits keep acknowledgements and
// write receipts ordered without holding a database lock during remote calls.
export function atomicWrite(file, bytes) {
  const temp = file + ".next";
  const fd = openSync(temp, "w", 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, file);
  const dir = openSync(path.dirname(file), "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

let filename;
let state;
let files;
const context = new AsyncLocalStorage();

export function openJournal(dir, targets) {
  files = targets;
  filename = path.join(dir, "operations.json");
  state = existsSync(filename)
    ? JSON.parse(readFileSync(filename, "utf8"))
    : { version: 1, updates: {}, weeks: {}, limits: {} };
  if (state?.version !== 1 || !state.updates || !state.weeks || !state.limits) {
    throw new Error("Invalid operations journal");
  }
  recoverWrite();
}

export function journal() {
  return state;
}

export function persist() {
  // Continuing after a failed journal write could acknowledge uncommitted work.
  try {
    atomicWrite(filename, JSON.stringify(state));
  } catch {
    console.error("Cannot commit operations journal. Restart required.");
    process.exit(1);
  }
}

export function recoverWrite() {
  if (!state.write) return;
  const { name, data } = state.write;
  if (!Object.hasOwn(files, name)) throw new Error("Invalid write target");
  atomicWrite(files[name], JSON.stringify(data, null, 2));
  delete state.write;
  persist();
}

export function runJob(job, fn) {
  return context.run({ job, key: "", sent: 0 }, fn);
}

export async function once(key, fn) {
  const parent = context.getStore();
  if (!parent) return fn();
  const id = parent.key + "/" + key;
  const steps = parent.job.steps;
  if (Object.hasOwn(steps, id)) return steps[id].value;
  const value = await context.run({ ...parent, key: id }, fn);
  steps[id] = { value };
  persist();
  return value;
}

export function sendOnce(fn) {
  const current = context.getStore();
  return current ? once("send-" + current.sent++, async () => {
    const reply = await fn();
    return reply?.message_id;
  }) : fn();
}

// Store mutations have a dedicated step. Write the result and redo data in
// the same commit, then replace the lowdb file before releasing its lock.
export function commitStore(name, data, result) {
  const current = context.getStore();
  if (!current?.key) {
    atomicWrite(files[name], JSON.stringify(data, null, 2));
    return;
  }
  current.job.steps[current.key] = { value: result };
  state.write = { name, data };
  persist();
  try {
    recoverWrite();
  } catch {
    console.error("Cannot apply pending data write. Restart required.");
    process.exit(1);
  }
}
