/** Vybase Functions: create, bundle, deploy, serve locally, logs, secrets. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ManagementClient } from "./management/index.js";

const FUNCTIONS_DIR = path.join("vybase", "functions");
const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const BANNER = 'import { createRequire as __vybaseCreateRequire } from "node:module"; const require = __vybaseCreateRequire(import.meta.url);';

export const FUNCTIONS_HELP = `Functions (server code: vybase/functions/<name>/index.ts)
  functions new <name> [--template hello|ai-proxy|payment-webhook|welcome-email|on-new-document|daily-cleanup|…]
  functions deploy [name …] [--project <id>]      Bundle (npm packages included) and deploy; all when no name
  functions serve [--port 8788]                   Run them locally with hot reload (env: vybase/functions/.env)
  functions list [--project <id>]
  functions logs <name> [--errors] [--follow]
  functions invoke <name> [--data '{"a":1}'] [--method POST] [--path /x]
  functions secrets list | set KEY=value … | unset KEY
  functions rollback <name> <deployment-id> · functions delete <name> --yes`;

export class FnError extends Error {}

export interface FunctionConfig {
  project?: string;
  functions?: Record<
    string,
    {
      source?: string;
      access?: string;
      timeout_s?: number;
      memory_mb?: number;
      cors_origins?: string[];
      rate_limit_per_minute?: number;
      description?: string;
    }
  >;
}

export function readConfigFile(): FunctionConfig {
  try {
    return JSON.parse(readFileSync("vybase.config.json", "utf8")) as FunctionConfig;
  } catch {
    return {};
  }
}

function entryOf(name: string, cfg: FunctionConfig = readConfigFile()): string {
  const src = cfg.functions?.[name]?.source;
  if (src) {
    if (!existsSync(src)) throw new FnError(`vybase.config.json says "${name}" is in ${src}, but that file doesn't exist.`);
    return src;
  }
  for (const f of ["index.ts", "index.js", "index.mjs", "index.tsx"]) {
    const p = path.join(FUNCTIONS_DIR, name, f);
    if (existsSync(p)) return p;
  }
  throw new FnError(`No code for "${name}": create ${path.join(FUNCTIONS_DIR, name, "index.ts")} (vybase functions new ${name}).`);
}

function localFunctions(): string[] {
  if (!existsSync(FUNCTIONS_DIR)) return [];
  return readdirSync(FUNCTIONS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && NAME.test(d.name) && !d.name.startsWith("_"))
    .filter((d) => ["index.ts", "index.js", "index.mjs", "index.tsx"].some((f) => existsSync(path.join(FUNCTIONS_DIR, d.name, f))))
    .map((d) => d.name);
}

export async function bundle(entry: string): Promise<string> {
  const { build } = await import("esbuild");
  try {
    const r = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
      target: "node20",
      sourcemap: "inline",
      sourcesContent: false,
      banner: { js: BANNER },
      external: [...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
      logLevel: "silent",
    });
    return r.outputFiles[0]!.text;
  } catch (e) {
    const err = e as { errors?: { location?: { file: string; line: number; column: number }; text: string }[]; message: string };
    const errs = err.errors ?? [];
    throw new FnError(
      `Build failed:\n${errs.slice(0, 5).map((x) => `  ${x.location ? `${x.location.file}:${x.location.line}:${x.location.column}: ` : ""}${x.text}`).join("\n") || err.message}`,
    );
  }
}

function parseEnvFile(p: string): Record<string, string> {
  if (!existsSync(p)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(p, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith("#")) continue;
    out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, "$2");
  }
  return out;
}

const HELLO = `// Called from your app: await zyv.functions.invoke("NAME", { body: { name: "Asha" } })
export default async function (req: Request, ctx) {
  const { name } = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  return Response.json({ message: \`Hello \${name ?? "there"}!\`, user: ctx.user?.id ?? null });
}
`;

export interface FunctionsOptions {
  project?: string;
  template?: string;
  data?: string;
  method?: string;
  path?: string;
  port?: string;
  errors?: boolean;
  follow?: boolean;
  yes?: boolean;
  message?: string;
}

export async function functionsCommand(
  sub: string | undefined,
  args: string[],
  o: FunctionsOptions,
  client: () => Promise<ManagementClient>,
  out: (data: unknown, human: () => void) => void,
  json: boolean | undefined,
) {
  const cfg = readConfigFile();
  const projectId = () => {
    const id = o.project ?? cfg.project;
    if (!id) throw new FnError("Which project? Pass --project <id> or run it next to vybase.config.json (vybase config pull --project <id>).");
    return id;
  };
  switch (sub) {
    case "new": {
      const name = args[0];
      if (!name || !NAME.test(name)) throw new FnError("Give it a name: lowercase letters, numbers, - or _ (vybase functions new hello).");
      const dir = path.join(FUNCTIONS_DIR, name);
      const file = path.join(dir, "index.ts");
      if (existsSync(file)) throw new FnError(`${file} already exists.`);
      let code = HELLO.replace("NAME", name);
      let setup: string | undefined;
      if (o.template && o.template !== "hello") {
        const c = await client();
        const t = (await c.functions.templates(projectId())).find((x) => x.id === o.template);
        if (!t) throw new FnError(`No template "${o.template}".`);
        code = t.code;
        setup = t.setup;
      }
      await mkdir(dir, { recursive: true });
      await writeFile(file, code);
      return out({ file }, () =>
        console.log(`Wrote ${file}.${setup ? `\nAfter deploying: ${setup}` : ""}\nTry it locally: vybase functions serve · deploy: vybase functions deploy ${name}`),
      );
    }
    case "deploy": {
      const c = await client();
      const pid = projectId();
      const names = args.length ? args : localFunctions();
      if (!names.length) throw new FnError(`No functions in ${FUNCTIONS_DIR}/ yet. Make one: vybase functions new hello`);
      const existing = new Set((await c.functions.list(pid)).functions.map((f) => f.name));
      const results: unknown[] = [];
      for (const name of names) {
        if (!NAME.test(name)) throw new FnError(`"${name}" isn't a valid function name.`);
        const code = await bundle(entryOf(name, cfg));
        const kb = Math.round(Buffer.byteLength(code) / 1024);
        const message = o.message;
        if (existing.has(name)) {
          const r = await c.functions.deploy(pid, name, { bundle: code, message });
          results.push(r);
          if (!json) console.log(`✓ ${name} v${r.deployment.version} (${kb} KB) → ${r.function.url}`);
        } else {
          const s = cfg.functions?.[name] ?? {};
          const f = await c.functions.create(pid, {
            name,
            bundle: code,
            message,
            ...(s.access ? { access: s.access } : {}),
            ...(s.timeout_s ? { timeout_s: s.timeout_s } : {}),
            ...(s.memory_mb ? { memory_mb: s.memory_mb } : {}),
            ...(s.cors_origins ? { cors_origins: s.cors_origins } : {}),
            ...(s.rate_limit_per_minute !== undefined ? { rate_limit_per_minute: s.rate_limit_per_minute } : {}),
            ...(s.description ? { description: s.description } : {}),
          });
          results.push(f);
          if (!json) console.log(`✓ ${name} created, v1 (${kb} KB, ${f.access === "signed_in" ? "signed-in users" : f.access}) → ${f.url}`);
        }
      }
      if (json) console.log(JSON.stringify(results, null, 2));
      else if (cfg.functions && Object.keys(cfg.functions).some((n) => names.includes(n))) console.log("Schedules, triggers and settings in vybase.config.json: vybase config push");
      return;
    }
    case "list": {
      const c = await client();
      const r = await c.functions.list(projectId());
      return out(r, () => {
        if (!r.functions.length) return console.log("No functions yet. Make one: vybase functions new hello");
        for (const f of r.functions) {
          console.log(
            `${f.name.padEnd(24)} v${String(f.version ?? "-").padEnd(4)} ${f.access.padEnd(10)} ${String(f.calls_24h).padStart(6)} calls ${String(f.errors_24h).padStart(4)} failed (24h)${f.paused ? "  PAUSED" : ""}`,
          );
          console.log(`  ${f.url}`);
        }
      });
    }
    case "logs": {
      const c = await client();
      const pid = projectId();
      const name = args[0];
      const print = (list: Awaited<ReturnType<ManagementClient["functions"]["logs"]>>["invocations"]) => {
        for (const i of [...list].reverse()) {
          console.log(
            `${i.created_at.slice(0, 19).replace("T", " ")}  ${i.function}  ${i.trigger} ${i.method ?? ""} ${i.path ?? ""}  ${i.status ?? "-"} ${i.outcome}  ${i.duration_ms} ms${i.error ? `  ${i.error}` : ""}`,
          );
          for (const l of i.logs ?? []) console.log(`    ${l.level === "error" ? "ERR " : l.level === "warn" ? "WARN" : "    "} ${l.msg}`);
        }
      };
      const first = await c.functions.logs(pid, { name, errorsOnly: o.errors, limit: 30 });
      if (!o.follow) return out(first, () => (first.invocations.length ? print(first.invocations) : console.log(`No calls in the last ${first.kept_days} day(s).`)));
      print(first.invocations);
      let seen = new Set(first.invocations.map((i) => i.id));
      console.log("— following (Ctrl+C to stop) —");
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        const next = (await c.functions.logs(pid, { name, errorsOnly: o.errors, limit: 50 })).invocations.filter((i) => !seen.has(i.id));
        if (next.length) print(next);
        seen = new Set([...seen, ...next.map((i) => i.id)]);
      }
    }
    case "invoke": {
      const c = await client();
      const name =
        args[0] ??
        (() => {
          throw new FnError("Which function? vybase functions invoke <name>");
        })();
      const r = await c.functions.invoke(projectId(), name, { method: o.method ?? (o.data ? "POST" : "GET"), path: o.path ?? "", ...(o.data !== undefined ? { body: o.data } : {}) });
      return out(r, () => {
        console.log(`${r.status}${r.error ? ` ${r.error.code}: ${r.error.message}` : ""} · ${r.duration_ms} ms${r.cold_start ? " (cold start)" : ""}`);
        if (r.body) console.log(r.body);
        if (r.logs.length) console.log(`--- logs\n${r.logs.map((l) => `[${l.level}] ${l.msg}`).join("\n")}`);
        if (!r.ok) process.exitCode = 1;
      });
    }
    case "secrets": {
      const c = await client();
      const pid = projectId();
      const action = args[0];
      if (action === "set") {
        const pairs = args.slice(1);
        if (!pairs.length) throw new FnError("vybase functions secrets set OPENAI_API_KEY=sk-… [MORE=…]   (or --env-file: secrets set $(cat .env))");
        const secrets: Record<string, string> = {};
        for (const p of pairs) {
          const i = p.indexOf("=");
          if (i < 1) throw new FnError(`"${p}" isn't KEY=value.`);
          secrets[p.slice(0, i)] = p.slice(i + 1);
        }
        const list2 = await c.functions.secrets.set(pid, secrets);
        return out(list2, () => console.log(`Saved ${Object.keys(secrets).join(", ")}. Functions read them as process.env.<NAME> (warm ones restart).`));
      }
      if (action === "unset") {
        for (const n of args.slice(1)) await c.functions.secrets.delete(pid, n);
        return out({ deleted: args.slice(1) }, () => console.log(`Removed ${args.slice(1).join(", ")}.`));
      }
      const list = await c.functions.secrets.list(pid);
      return out(list, () => (list.length ? list.forEach((s) => console.log(`${s.name.padEnd(32)} ${s.digest}  ${s.updated_at.slice(0, 10)}`)) : console.log("No secrets. Add one: vybase functions secrets set NAME=value")));
    }
    case "rollback": {
      const c = await client();
      const [name, dep] = args;
      if (!name || !dep) throw new FnError("vybase functions rollback <name> <deployment-id> (ids: vybase functions versions <name>)");
      const f = await c.functions.rollback(projectId(), name, dep);
      return out(f, () => console.log(`${name} is on version ${f.version} again.`));
    }
    case "versions": {
      const c = await client();
      const name =
        args[0] ??
        (() => {
          throw new FnError("vybase functions versions <name>");
        })();
      const r = await c.functions.get(projectId(), name);
      return out(r.deployments, () =>
        r.deployments.forEach((d) => console.log(`${d.active ? "*" : " "} v${String(d.version).padEnd(4)} ${d.id}  ${d.created_at.slice(0, 16).replace("T", " ")}  ${d.via.padEnd(8)} ${d.message ?? ""}`)),
      );
    }
    case "delete": {
      const c = await client();
      const name =
        args[0] ??
        (() => {
          throw new FnError("vybase functions delete <name> --yes");
        })();
      if (!o.yes) throw new FnError(`This deletes "${name}", its versions, schedules and logs. Add --yes to confirm.`);
      await c.functions.delete(projectId(), name);
      return out({ deleted: name }, () => console.log(`Deleted ${name}.`));
    }
    case "serve":
      return serve(Number(o.port ?? 8788), cfg);
    default:
      console.log(FUNCTIONS_HELP);
  }
}

async function serve(port: number, cfg: FunctionConfig) {
  const tmp = await mkdtemp(path.join(tmpdir(), "vybase-fn-"));
  let n = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://localhost:${port}`);
    const [name, ...rest] = url.pathname.split("/").filter(Boolean);
    const t0 = Date.now();
    try {
      if (!name) {
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end(`Vybase functions (local): ${localFunctions().map((f) => `http://localhost:${port}/${f}`).join("  ") || "none yet"}\n`);
      }
      const file = path.join(tmp, `${name}.${++n}.mjs`);
      await writeFile(file, await bundle(entryOf(name, cfg)));
      Object.assign(process.env, parseEnvFile(path.join(FUNCTIONS_DIR, ".env")), { VYBASE_PROJECT_ID: cfg.project ?? "local" });
      const mod = (await import(pathToFileURL(file).href)) as {
        default?: ((req: Request, ctx: unknown) => Promise<Response> | Response) | { fetch: (req: Request, ctx: unknown) => Promise<Response> | Response };
        fetch?: (req: Request, ctx: unknown) => Promise<Response> | Response;
        scheduled?: (ev: unknown, ctx: unknown) => Promise<unknown>;
        event?: (ev: unknown, ctx: unknown) => Promise<unknown>;
      };
      const d = mod.default;
      const handler = typeof d === "function" ? d : d && typeof d.fetch === "function" ? d.fetch.bind(d) : mod.fetch;
      const chunks: Buffer[] = [];
      for await (const ch of req) chunks.push(ch as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
      let user: Record<string, unknown> | null = null;
      const bearer = headers.get("authorization")?.replace(/^Bearer\s+/i, "");
      if (bearer && bearer.split(".").length === 3) {
        try {
          const p = JSON.parse(Buffer.from(bearer.split(".")[1]!, "base64url").toString("utf8")) as { sub?: string };
          user = { id: p.sub, ...p };
        } catch {
          user = null;
        }
      }
      const waits: Promise<unknown>[] = [];
      const ctx = { user, trigger: "http", executionId: `local_${n}`, env: process.env, waitUntil: (p: Promise<unknown>) => waits.push(p) };
      let response: Response;
      const kind = req.headers["x-vybase-trigger"];
      if ((kind === "schedule" || kind === "event") && typeof (kind === "schedule" ? mod.scheduled : mod.event) === "function") {
        const ev = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        const r = await (kind === "schedule" ? mod.scheduled! : mod.event!)(ev, { ...ctx, trigger: kind });
        response = r instanceof Response ? r : r === undefined ? new Response(null, { status: 204 }) : Response.json(r);
      } else {
        if (!handler) throw new Error(`${name} has no request handler (export default async function (req, ctx) { … }).`);
        const body = chunks.length && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined;
        response = await handler(new Request(`http://localhost:${port}/${[name, ...rest].join("/")}${url.search}`, { method: req.method, headers, body }), ctx);
      }
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(Buffer.from(await response.arrayBuffer()));
      console.log(`${req.method} /${name}${rest.length ? `/${rest.join("/")}` : ""} → ${response.status} (${Date.now() - t0} ms)`);
      await Promise.allSettled(waits);
    } catch (e) {
      console.error(`${req.method} ${url.pathname} failed:`, e instanceof FnError ? e.message : e);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "function_error", message: (e as Error).message } }));
    }
  });
  const stop = () => {
    server.close();
    void rm(tmp, { recursive: true, force: true }).finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise<void>((r) => server.listen(port, r));
  console.log(`Functions running at http://localhost:${port}/<name> (rebuilt on every call; secrets from ${path.join(FUNCTIONS_DIR, ".env")}).`);
  for (const f of localFunctions()) console.log(`  http://localhost:${port}/${f}`);
  console.log("Scheduled/event handlers: send x-vybase-trigger: schedule|event with the event as JSON.");
}
