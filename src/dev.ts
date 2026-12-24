/** Local development: run Vybase on this computer and keep functions, config and migrations in sync. */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, watch } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { bundle, type FunctionConfig } from "./functions.js";
import { createManagementClient, envLines, type ManagementClient } from "./management/index.js";

const DEV_VERSION = "0.1.0";
const FN_NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ENTRY = ["index.ts", "index.js", "index.mjs", "index.tsx"];

interface DevState {
  project: string;
  publishable: string;
  secret: string;
  functions?: Record<string, string>;
}

interface SeedFile {
  collections?: Record<string, Record<string, unknown>[]>;
  sql?: string;
}

interface SyncReport {
  functions: string[];
  migrations: string[];
  config: string[];
  seeded: { documents: number; sql: boolean } | null;
  warnings: string[];
}

function readJson(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${path.basename(file)} isn't valid JSON: ${(e as Error).message}`);
  }
}

function parseEnv(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (m && !line.trim().startsWith("#")) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

function functionEntries(root: string, cfg?: FunctionConfig): Map<string, string> {
  const out = new Map<string, string>();
  const dir = path.join(root, "vybase", "functions");
  if (existsSync(dir)) {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (!d.isDirectory() || !FN_NAME.test(d.name) || d.name.startsWith("_")) continue;
      const f = ENTRY.map((e) => path.join(dir, d.name, e)).find((p) => existsSync(p));
      if (f) out.set(d.name, f);
    }
  }
  for (const [name, s] of Object.entries(cfg?.functions ?? {})) if (s.source && existsSync(path.join(root, s.source))) out.set(name, path.join(root, s.source));
  return out;
}

function migrationFiles(root: string): { name: string; sql: string }[] {
  const dir = path.join(root, "vybase", "migrations");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .map((f) => ({ name: f, sql: readFileSync(path.join(dir, f), "utf8") }));
}

function readSeed(root: string): SeedFile | undefined {
  const raw = readJson(path.join(root, "vybase", "seed.json")) as SeedFile | Record<string, Record<string, unknown>[]> | undefined;
  const seed: SeedFile = {};
  if (raw) {
    if ((raw as SeedFile).collections || typeof (raw as SeedFile).sql === "string") Object.assign(seed, raw);
    else seed.collections = raw as Record<string, Record<string, unknown>[]>;
  }
  const sqlFile = path.join(root, "vybase", "seed.sql");
  if (!seed.sql && existsSync(sqlFile)) seed.sql = readFileSync(sqlFile, "utf8");
  return seed.collections || seed.sql ? seed : undefined;
}

async function devSync(
  c: ManagementClient,
  api: string,
  state: DevState,
  root: string,
  opts: { only?: { functions?: string[]; config?: boolean; migrations?: boolean }; seed?: boolean; token?: string; fetch?: typeof fetch } = {},
): Promise<SyncReport> {
  const report: SyncReport = { functions: [], migrations: [], config: [], seeded: null, warnings: [] };
  const only = opts.only;
  const spec = readJson(path.join(root, "vybase.config.json")) as FunctionConfig | undefined;
  const pid = state.project;
  const entries = functionEntries(root, spec);
  const wanted = only ? (only.functions ?? []) : [...entries.keys()];
  if (wanted.length) {
    const existing = new Map((await c.functions.list(pid)).functions.map((f) => [f.name, f]));
    for (const name of wanted) {
      const entry = entries.get(name);
      if (!entry) continue;
      let code: string;
      try {
        code = await bundle(entry);
      } catch (e) {
        report.warnings.push(`${name}: ${(e as Error).message}`);
        continue;
      }
      const s = spec?.functions?.[name] ?? {};
      try {
        const hash = createHash("sha256").update(code).digest("hex");
        if (existing.has(name) && state.functions?.[name] === hash) continue;
        if (existing.has(name)) {
          await c.functions.deploy(pid, name, { bundle: code, message: "vybase dev" });
        } else {
          await c.functions.create(pid, {
            name,
            bundle: code,
            message: "vybase dev",
            ...(s.access ? { access: s.access } : {}),
            ...(s.timeout_s ? { timeout_s: s.timeout_s } : {}),
            ...(s.memory_mb ? { memory_mb: s.memory_mb } : {}),
            ...(s.cors_origins ? { cors_origins: s.cors_origins } : {}),
            ...(s.rate_limit_per_minute !== undefined ? { rate_limit_per_minute: s.rate_limit_per_minute } : {}),
            ...(s.description ? { description: s.description } : {}),
          });
        }
        state.functions = { ...state.functions, [name]: hash };
        report.functions.push(name);
      } catch (e) {
        report.warnings.push(`${name}: ${(e as Error).message}`);
      }
    }
  }
  if (!only || only.functions?.length) {
    const secrets = parseEnv(path.join(root, "vybase", "functions", ".env"));
    if (Object.keys(secrets).length) await c.functions.secrets.set(pid, secrets).catch((e: Error) => report.warnings.push(`secrets: ${e.message}`));
  }
  if (spec && (!only || only.config)) {
    const local = { ...spec, project: pid };
    try {
      const p = await c.config.plan(pid, local);
      if (p.changes.length) {
        const r = await c.config.apply(pid, local, { expectedPlan: p.hash, source: "cli" });
        report.config.push(...r.applied);
        if (r.error) report.warnings.push(`vybase.config.json: ${r.error.change ? `${r.error.change}: ` : ""}${r.error.message}`);
      }
    } catch (e) {
      report.warnings.push(`vybase.config.json: ${(e as Error).message}`);
    }
  }
  const migrations = !only || only.migrations ? migrationFiles(root) : [];
  if (migrations.length) {
    try {
      const s = await c.sql.status(pid);
      if (!s.enabled) await c.sql.enable(pid);
      report.migrations = (await c.sql.migrate(pid, migrations)).applied;
    } catch (e) {
      report.warnings.push(`migrations: ${(e as Error).message}`);
    }
  }
  if (opts.seed) {
    const seed = readSeed(root);
    if (seed) {
      report.seeded = { documents: 0, sql: false };
      const doFetch = opts.fetch ?? fetch;
      for (const [collection, docs] of Object.entries(seed.collections ?? {})) {
        if (opts.token) {
          await doFetch(`${api}/v1/platform/projects/${encodeURIComponent(pid)}/database/collections`, {
            method: "POST",
            headers: { authorization: `Bearer ${opts.token}`, "content-type": "application/json" },
            body: JSON.stringify({ name: collection }),
          }).catch(() => undefined);
        }
        for (let i = 0; i < docs.length; i += 500) {
          const ops = docs.slice(i, i + 500).map((d) => {
            const { id, ...data } = d;
            return typeof id === "string" && id ? { op: "set", collection, id, data } : { op: "create", collection, data };
          });
          const res = await doFetch(`${api}/db/v1/_batch`, { method: "POST", headers: { "content-type": "application/json", "x-zyvraon-key": state.secret }, body: JSON.stringify({ ops }) });
          if (!res.ok) {
            const j = (await res.json().catch(() => null)) as { error?: { message: string } } | null;
            report.warnings.push(`seed.json (${collection}): ${j?.error?.message ?? res.status}`);
            break;
          }
          report.seeded.documents += ops.length;
        }
      }
      if (seed.sql?.trim()) {
        try {
          const s = await c.sql.status(pid);
          if (!s.enabled) await c.sql.enable(pid);
          await c.sql.query(pid, seed.sql, { confirm: true });
          report.seeded.sql = true;
        } catch (e) {
          report.warnings.push(`seed.sql: ${(e as Error).message}`);
        }
      }
    }
  }
  return report;
}

function serverCommand(dataDir: string, port: number): { cmd: string; args: string[] } {
  const extra = ["--data-dir", dataDir, "--port", String(port), "--quiet"];
  const own = process.env.VYBASE_DEV_SERVER;
  if (own) return own.endsWith(".ts") ? { cmd: process.platform === "win32" ? "npx.cmd" : "npx", args: ["tsx", own, ...extra] } : { cmd: process.execPath, args: [own, ...extra] };
  try {
    const pkg = createRequire(import.meta.url).resolve("@vybase/dev/package.json");
    return { cmd: process.execPath, args: [path.join(path.dirname(realpathSync(pkg)), "dist", "local.js"), ...extra] };
  } catch {
    return { cmd: process.platform === "win32" ? "npx.cmd" : "npx", args: ["-y", `@vybase/dev@${DEV_VERSION}`, ...extra] };
  }
}

function startServer(dataDir: string, port: number): Promise<{ child: ChildProcess; url: string; token: string }> {
  const { cmd, args } = serverCommand(dataDir, port);
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
  return new Promise((resolve, reject) => {
    let ready = false;
    const err: string[] = [];
    createInterface({ input: child.stdout! }).on("line", (line) => {
      if (!ready && line.startsWith("VYBASE_DEV_READY ")) {
        ready = true;
        const info = JSON.parse(line.slice(17)) as { url: string; token: string };
        resolve({ child, ...info });
      } else if (ready) console.log(line);
    });
    createInterface({ input: child.stderr! }).on("line", (line) => (ready ? console.error(line) : err.push(line)));
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!ready) reject(new Error(`The local server stopped (code ${code}).${err.length ? `\n${err.slice(-15).join("\n")}` : ""}`));
    });
  });
}

const show = (r: SyncReport) => {
  if (r.functions.length) console.log(`  ✓ functions: ${r.functions.join(", ")}`);
  if (r.config.length) console.log(`  ✓ config: ${r.config.length} change(s)`);
  if (r.migrations.length) console.log(`  ✓ migrations: ${r.migrations.join(", ")}`);
  if (r.seeded) console.log(`  ✓ test data: ${r.seeded.documents} document(s)${r.seeded.sql ? " + seed.sql" : ""}`);
  for (const w of r.warnings) console.log(`  ! ${w}`);
};

export async function devCommand(o: { port?: string; reset?: boolean; write?: string; framework?: string; json?: boolean }) {
  const root = process.cwd();
  const base = path.join(root, ".vybase");
  const dataDir = path.join(base, "dev");
  const port = Number(o.port ?? 54321);
  if (o.reset) await rm(dataDir, { recursive: true, force: true });
  await mkdir(dataDir, { recursive: true });
  if (!existsSync(path.join(base, ".gitignore"))) await writeFile(path.join(base, ".gitignore"), "*\n");
  console.log("Starting Vybase on this computer…");
  const { child, url, token } = await startServer(dataDir, port);
  const stop = () => {
    child.kill("SIGTERM");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  const c = createManagementClient({ url, token });
  const stateFile = path.join(dataDir, "state.json");
  let state = readJson(stateFile) as DevState | undefined;
  if (state && !(await c.projects.get(state.project).catch(() => null))) state = undefined;
  let fresh = false;
  if (!state) {
    const p = await c.projects.create(`${path.basename(root)} (local)`);
    state = { project: p.project.id, publishable: p.keys.publishable, secret: p.keys.secret };
    await writeFile(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
    fresh = true;
  }
  const report = await devSync(c, url, state, root, { seed: fresh, token });
  const save = () => writeFile(stateFile, JSON.stringify(state, null, 2), { mode: 0o600 });
  await save();
  if (o.write) await writeFile(path.join(root, o.write), envLines(o.framework ?? "", url, state.publishable), { flag: "a" });
  if (o.json) console.log(JSON.stringify({ url, project: state.project, publishable_key: state.publishable, secret_key: state.secret, ...report }, null, 2));
  else {
    console.log(`\nVybase is running at ${url}\n`);
    console.log(`  API URL          ${url}`);
    console.log(`  Publishable key  ${state.publishable}`);
    console.log(`  Secret key       ${state.secret}   (local only)`);
    console.log(`  SQL / data       ${path.relative(root, dataDir)}/  (--reset starts clean)`);
    console.log(`  Emails and phone codes are printed here instead of being sent.\n`);
    show(report);
    console.log(`\nPoint your app at it:\n${envLines(o.framework ?? "vite", url, state.publishable).replace(/^/gm, "  ")}`);
    console.log("Watching vybase.config.json and vybase/ for changes. Ctrl+C stops.");
  }
  const s = state;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = { functions: new Set<string>(), config: false, migrations: false };
  const flush = async () => {
    const only = { functions: [...pending.functions], config: pending.config, migrations: pending.migrations };
    pending.functions.clear();
    pending.config = pending.migrations = false;
    const r = await devSync(c, url, s, root, { only }).catch((e: Error) => ({ functions: [], migrations: [], config: [], seeded: null, warnings: [e.message] }));
    await save();
    if (r.functions.length || r.config.length || r.migrations.length || r.warnings.length) {
      console.log(`[${new Date().toLocaleTimeString()}] updated`);
      show(r);
    }
  };
  const queue = (rel: string) => {
    const parts = rel.split(/[\\/]/);
    if (rel === "vybase.config.json") pending.config = true;
    else if (parts[0] === "functions" && parts[1]) {
      if (parts[1] === ".env") for (const n of functionEntries(root).keys()) pending.functions.add(n);
      else pending.functions.add(parts[1]);
    } else if (parts[0] === "migrations") pending.migrations = true;
    else if (parts[0] === "seed.json" || parts[0] === "seed.sql") return console.log("Test data changed: `vybase dev --reset` loads it into a clean database.");
    else return;
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), 300);
  };
  if (existsSync(path.join(root, "vybase"))) watch(path.join(root, "vybase"), { recursive: true }, (_e, f) => f && queue(String(f)));
  watch(root, (_e, f) => f === "vybase.config.json" && queue("vybase.config.json"));
  await new Promise<void>((resolve) => child.once("exit", () => resolve()));
  console.log("The local server stopped.");
}
