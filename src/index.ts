#!/usr/bin/env node
import { chmod, mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { createManagementClient, envLines, VybaseApiError, type ManagementClient } from "./management/index.js";
import { collectSiteFiles, findOutputDir } from "./management/node.js";
import { FnError, FUNCTIONS_HELP, functionsCommand } from "./functions.js";
import { devCommand } from "./dev.js";

const DEFAULT_API = "https://api.vybase.in";
const CONFIG_DIR = process.env.VYBASE_CONFIG_DIR ?? path.join(process.env.XDG_CONFIG_HOME ?? path.join(homedir(), ".config"), "vybase");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

interface Config {
  token?: string;
  apiUrl?: string;
}

const HELP = `Vybase CLI

Usage: vybase <command> [options]

  login [--token <zyv_pat_…>] [--api-url <url>]   Save a personal access token (dashboard → Access tokens)
  logout                                          Forget the saved token
  whoami                                          Show the signed-in account

  init [--framework vite|next|nuxt|expo|astro|node] [--file .env.local]
                                                  Pick or create a project and write its keys to an env file
  projects list                                   List your projects
  projects create <name>                          Create a project (prints the secret key once)
  keys <project-id>                               Show the API URL and publishable key
  env <project-id> [--framework …] [--write <file>]
                                                  Print (or append) env lines for a project

  users list <project-id> [--search <text>] [--page <n>]
  users ban|unban|delete <project-id> <user-id>
  settings get <project-id>
  settings set <project-id> key=value [key=value …]
                                                  e.g. google_enabled=true redirect_urls=https://a.com,https://b.com/*
  logs <project-id> [--event <name>] [--limit <n>]

Moving in and out
  export <project-id> [--out file.zip]              Everything in one zip (users, data, SQL, files, functions, config)
  import firebase --project <id> --users users.json --hash-config hash.json [--data <folder>] [--owner-field uid]
  import supabase --project <id> --users users.json [--data <folder>] [--owner-field user_id]
                                                  users.json: \`firebase auth:export users.json --format=json\`, or
                                                  Supabase's auth.users rows as JSON. People keep their id and
                                                  password. --data: one <collection>.json per collection.

Hosting
  deploy [folder] [--site <name>] [--project <id>] [--preview] [--branch <b>] [--message <m>]
                                                  Upload a built site (dist/, build/, out/ … found automatically)
  sites list <project-id>                         Your sites and their live URLs
  sites create <project-id> <name>                Create <name>.zyvraone.site
  deployments <site>                              Recent deployments of a site
  rollback <site> <deployment-id>                 Make an older deployment live again (instant)
  domains add <site> <example.com>                Connect your own domain

Local development (no Docker, no internet)
  dev [--port 54321] [--reset] [--write .env.local --framework vite]
                                                  Run all of Vybase on this computer: sign-in, database, SQL,
                                                  storage, functions. Applies vybase.config.json, deploys
                                                  vybase/functions, runs vybase/migrations, loads vybase/seed.json
                                                  and seed.sql, and redeploys on every save. Data: .vybase/dev/

Backend as code (vybase.config.json: sign-in, database, storage, email, functions in one file)
  config pull [--project <id>] [--file <f>]       Write the project's backend to vybase.config.json
  config plan [--prune]                           Show what pushing the file would change (changes nothing)
  config push [--prune] [--yes]                   Make the project match the file (asks first; --yes for scripts/AI)
                                                  --prune also deletes what the file doesn't list (never data:
                                                  collections with documents and buckets with files are kept)
  config history                                  Earlier pushes
  types [--project <id>] [--out vybase.d.ts]      TypeScript types for your collections
  check [--project <id>]                          Security check: risky settings and how to fix each
  config revert <revision-id>                     Put the project back as it was before that push

SQL database (the project's own Postgres)
  db status [--project <id>]                      Is it on, size, tables, connection string (without the password)
  db enable [--project <id>]                      Turn it on (prints the password for outside tools once)
  db migrate [--dir vybase/migrations] [--project <id>] [--dry-run]
                                                  Apply the .sql files not applied yet, in name order (001_…, 002_…);
                                                  each runs once in a transaction; never edit one that ran, add a new one
  db new <name> [--dir vybase/migrations]         Create the next migration file (e.g. 003_add_orders.sql)
  db query "<sql>" [--project <id>] [--yes]       Run SQL (asks before statements that delete data)
  db password [--project <id>]                    New password for outside connections (the old one stops working)
  db testdata <collection> [--count 50] [--remove]  Indian sample documents (up to 1,000; --remove takes them out)

Branches (a copy of the project's backend with test data, never its real data; Pro)
  branch list [--project <id>]                    The project's branches
  branch create <name> [--seed vybase/seed.json] [--project <id>]
                                                  Copy SQL structure + migrations, config and function code; load
                                                  test data from vybase/seed.json and vybase/seed.sql when present
  branch seed <name> [--seed <file>]              Load test data again
  branch merge <name> [--yes] [--prune]           Show what the branch changes in the project, then apply it
                                                  (config, new SQL migrations, function code; data never moves)
  branch delete <name> [--yes]                    Delete a branch and everything in it

${FUNCTIONS_HELP}

AI apps
  mcp                                             Vybase as an MCP server over stdio (Claude Desktop, Cursor…):
                                                  { "command": "npx", "args": ["-y", "vybase", "mcp"] }
                                                  Uses your saved token (vybase login) or VYBASE_ACCESS_TOKEN.

Global: --json for machine-readable output. Env: VYBASE_ACCESS_TOKEN, VYBASE_API_URL.`;

async function readConfig(): Promise<Config> {
  try {
    return JSON.parse(await readFile(CONFIG_FILE, "utf8")) as Config;
  } catch {
    return {};
  }
}

async function writeConfig(c: Config) {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(CONFIG_FILE, JSON.stringify(c, null, 2), { mode: 0o600 });
  await chmod(CONFIG_FILE, 0o600);
}

class CliError extends Error {}

async function mcpStdio() {
  const cfg = await readConfig();
  const token = process.env.VYBASE_ACCESS_TOKEN ?? process.env.ZYVRAON_ACCESS_TOKEN ?? cfg.token;
  if (!token) throw new CliError("Not signed in. Run `npx vybase login` or set VYBASE_ACCESS_TOKEN (dashboard → Access tokens).");
  const api = (process.env.VYBASE_API_URL ?? process.env.ZYVRAON_API_URL ?? cfg.apiUrl ?? DEFAULT_API).replace(/\/+$/, "");
  const rl = createInterface({ input: process.stdin, terminal: false });
  let pending = Promise.resolve();
  rl.on("line", (line) => {
    if (!line.trim()) return;
    pending = pending.then(async () => {
      let id: unknown = null;
      try {
        id = (JSON.parse(line) as { id?: unknown }).id ?? null;
        const res = await fetch(`${api}/mcp`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
          body: line,
        });
        if (res.status === 202) return;
        if (res.status === 401) throw new Error("Vybase token rejected. Create a new one in the dashboard → Access tokens.");
        const text = await res.text();
        if (text.trim()) process.stdout.write(`${text.trim().replace(/\n/g, " ")}\n`);
      } catch (e) {
        if (id !== null) process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: (e as Error).message } })}\n`);
        else console.error(`[vybase mcp] ${(e as Error).message}`);
      }
    });
  });
  await new Promise<void>((resolve) => rl.on("close", () => void pending.then(resolve)));
}

async function client(): Promise<ManagementClient> {
  const cfg = await readConfig();
  const token = (process.env.VYBASE_ACCESS_TOKEN ?? process.env.ZYVRAON_ACCESS_TOKEN) ?? cfg.token;
  if (!token) throw new CliError("Not signed in. Run `vybase login` (create a token in the dashboard → Access tokens).");
  return createManagementClient({ url: (process.env.VYBASE_API_URL ?? process.env.ZYVRAON_API_URL) ?? cfg.apiUrl ?? DEFAULT_API, token });
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

function table(rows: Record<string, unknown>[], cols: string[]) {
  if (rows.length === 0) return console.log("(none)");
  const cell = (v: unknown) => (v === null || v === undefined ? "—" : String(v));
  const widths = cols.map((c) => Math.max(c.length, ...rows.map((r) => cell(r[c]).length)));
  console.log(cols.map((c, i) => c.toUpperCase().padEnd(widths[i]!)).join("  "));
  for (const r of rows) console.log(cols.map((c, i) => cell(r[c]).padEnd(widths[i]!)).join("  "));
}

function parseValue(v: string): unknown {
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null" || v === "") return null;
  return v;
}

const ARRAY_SETTINGS = new Set(["redirect_urls", "google_extra_client_ids"]);

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      token: { type: "string" },
      "api-url": { type: "string" },
      framework: { type: "string" },
      file: { type: "string" },
      write: { type: "string" },
      search: { type: "string" },
      page: { type: "string" },
      event: { type: "string" },
      limit: { type: "string" },
      site: { type: "string" },
      project: { type: "string" },
      preview: { type: "boolean", default: false },
      prune: { type: "boolean", default: false },
      dir: { type: "string" },
      seed: { type: "string" },
      reset: { type: "boolean", default: false },
      count: { type: "string" },
      remove: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      out: { type: "string" },
      yes: { type: "boolean", short: "y", default: false },
      branch: { type: "string" },
      users: { type: "string" },
      "hash-config": { type: "string" },
      "owner-field": { type: "string" },
      message: { type: "string" },
      template: { type: "string" },
      data: { type: "string" },
      method: { type: "string" },
      path: { type: "string" },
      port: { type: "string" },
      errors: { type: "boolean", default: false },
      follow: { type: "boolean", short: "f", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
  const json = values.json;
  const out = (data: unknown, human: () => void) => (json ? console.log(JSON.stringify(data, null, 2)) : human());
  const [cmd, sub, ...rest] = positionals;

  if (values.version) return console.log("0.1.0");
  if (values.help || !cmd || cmd === "help") return console.log(HELP);

  switch (cmd) {
    case "functions":
    case "fn":
      return functionsCommand(
        sub,
        rest,
        {
          project: values.project,
          template: values.template,
          data: values.data,
          method: values.method,
          path: values.path,
          port: values.port,
          errors: values.errors,
          follow: values.follow,
          yes: values.yes,
          message: values.message ?? (sub === "deploy" ? gitMessage() : undefined),
        },
        client,
        out,
        json,
      );
    case "mcp":
      return mcpStdio();
    case "dev":
      return devCommand({ port: values.port, reset: values.reset, write: values.write, framework: values.framework, json });
    case "login": {
      const apiUrl = values["api-url"] ?? (process.env.VYBASE_API_URL ?? process.env.ZYVRAON_API_URL) ?? DEFAULT_API;
      let token = values.token ?? "";
      if (!token) {
        console.log(`Create a token in the dashboard → Access tokens, then paste it here.`);
        token = await ask("Access token: ");
      }
      if (!token.startsWith("zyv_pat_")) throw new CliError("That doesn't look like a Vybase access token (it starts with zyv_pat_).");
      const me = await createManagementClient({ url: apiUrl, token }).me();
      await writeConfig({ token, apiUrl });
      return out({ email: me.email, apiUrl }, () => console.log(`Signed in as ${me.email}. Token saved to ${CONFIG_FILE}`));
    }
    case "logout":
      await writeConfig({});
      return console.log("Signed out.");
    case "whoami": {
      const c = await client();
      const me = await c.me();
      return out(me, () => console.log(`${me.email} (${me.id}) on ${c.url}`));
    }
    case "projects": {
      const c = await client();
      if (sub === "list" || !sub) {
        const list = await c.projects.list();
        return out(list, () => table(list as never, ["id", "name", "user_count", "created_at"]));
      }
      if (sub === "create") {
        const name = rest.join(" ") || (await ask("Project name: "));
        const r = await c.projects.create(name);
        return out(r, () => {
          console.log(`Created ${r.project.name} (${r.project.id})\n`);
          console.log(`API URL           ${c.url}`);
          console.log(`Publishable key   ${r.keys.publishable}`);
          console.log(`Secret key        ${r.keys.secret}   ← shown once; keep it on your server only`);
        });
      }
      throw new CliError(`Unknown: projects ${sub}`);
    }
    case "keys": {
      const c = await client();
      const id = need(sub, "project-id");
      const k = await c.keys(id);
      const pk = k.keys.find((x) => x.kind === "publishable")?.value;
      return out({ url: k.url, project_id: id, publishable_key: pk }, () => {
        console.log(`API URL           ${k.url}`);
        console.log(`Project ID        ${id}`);
        console.log(`Publishable key   ${pk}`);
        console.log(`Secret key        hidden — roll it in the dashboard if you lost it`);
      });
    }
    case "env": {
      const c = await client();
      const id = need(sub, "project-id");
      const k = await c.keys(id);
      const lines = envLines(values.framework ?? "node", k.url, k.keys.find((x) => x.kind === "publishable")?.value ?? "");
      if (values.write) {
        await appendFile(values.write, (existsSync(values.write) ? "\n" : "") + lines);
        return console.log(`Added Vybase keys to ${values.write}`);
      }
      return process.stdout.write(lines);
    }
    case "init": {
      const c = await client();
      const framework = values.framework ?? detectFramework();
      const file = values.file ?? (framework === "next" ? ".env.local" : ".env");
      const list = await c.projects.list();
      list.forEach((p, i) => console.log(`  ${i + 1}) ${p.name}  ${p.id}`));
      console.log(`  ${list.length + 1}) Create a new project`);
      const pick = Number(await ask("Choose a project: "));
      let id: string;
      if (pick >= 1 && pick <= list.length) id = list[pick - 1]!.id;
      else {
        const r = await c.projects.create(await ask("New project name: "));
        id = r.project.id;
        console.log(`Created ${r.project.name}. Secret key (shown once, server only): ${r.keys.secret}`);
      }
      const k = await c.keys(id);
      const lines = envLines(framework, k.url, k.keys.find((x) => x.kind === "publishable")?.value ?? "");
      await appendFile(file, (existsSync(file) ? "\n" : "") + lines);
      console.log(`\nWrote to ${file} (${framework}):\n${lines}\nNext: npm install @vybase/js — then createClient(<URL>, <PUBLISHABLE_KEY>).`);
      return;
    }
    case "users": {
      const c = await client();
      const id = need(rest[0], "project-id");
      if (sub === "list") {
        const r = await c.users.list(id, { q: values.search, page: values.page ? Number(values.page) : undefined });
        return out(r, () => {
          table(
            r.users.map((u) => ({ ...u, providers: u.providers.join(","), banned: u.banned ? "yes" : "" })) as never,
            ["id", "email", "phone", "providers", "banned", "last_sign_in_at"],
          );
          console.log(`\n${r.total} users · page ${r.page}`);
        });
      }
      const userId = need(rest[1], "user-id");
      if (sub === "ban" || sub === "unban") {
        const u = await c.users.update(id, userId, { banned: sub === "ban" });
        return out(u, () => console.log(`${u.email ?? u.phone} ${sub === "ban" ? "banned" : "unbanned"}.`));
      }
      if (sub === "delete") {
        await c.users.delete(id, userId);
        return console.log("User deleted.");
      }
      throw new CliError(`Unknown: users ${sub}`);
    }
    case "settings": {
      const c = await client();
      const id = need(rest[0], "project-id");
      if (sub === "get" || !sub) {
        const r = await c.settings.get(id);
        return out(r, () => {
          for (const [k, v] of Object.entries(r.settings)) console.log(`${k.padEnd(28)} ${Array.isArray(v) ? v.join(", ") || "—" : String(v ?? "—")}`);
          console.log(`${"callback_url".padEnd(28)} ${r.callback_url}`);
        });
      }
      if (sub === "set") {
        const patch: Record<string, unknown> = {};
        for (const pair of rest.slice(1)) {
          const eq = pair.indexOf("=");
          if (eq < 1) throw new CliError(`Expected key=value, got "${pair}"`);
          const k = pair.slice(0, eq);
          const v = pair.slice(eq + 1);
          patch[k] = ARRAY_SETTINGS.has(k) ? v.split(",").map((s) => s.trim()).filter(Boolean) : parseValue(v);
        }
        const s = await c.settings.update(id, patch);
        return out(s, () => console.log("Saved."));
      }
      throw new CliError(`Unknown: settings ${sub}`);
    }
    case "config": {
      const c = await client();
      const file = values.file ?? "vybase.config.json";
      const readSpec = () => {
        if (!existsSync(file)) throw new CliError(`No ${file} here. Run \`vybase config pull --project <id>\` first (or create it by hand).`);
        try {
          return JSON.parse(readFileSync(file, "utf8")) as { project?: string };
        } catch (e) {
          throw new CliError(`${file} isn't valid JSON: ${(e as Error).message}`);
        }
      };
      const projectOf = (spec?: { project?: string }) =>
        values.project ?? (typeof spec?.project === "string" ? spec.project : undefined) ?? need(rest[0], 'project-id (or "project" in the file, or --project)');
      const show = (lines: string[]) => lines.forEach((l) => console.log(`  ${l}`));
      if (sub === "pull") {
        const existing = existsSync(file) ? readSpec() : undefined;
        const id = projectOf(existing);
        const cfg = await c.config.get(id);
        if (existing && !values.yes && process.stdin.isTTY && !/^y/i.test(await ask(`${file} exists. Replace it with the project's current backend? [y/N] `))) return;
        await writeFile(file, `${JSON.stringify(cfg, null, 2)}\n`);
        return out(cfg, () => console.log(`Wrote ${file} for ${id}. Edit it, then \`vybase config plan\` and \`vybase config push\`.`));
      }
      if (sub === "plan" || sub === "push") {
        const spec = readSpec();
        const id = projectOf(spec);
        const p = await c.config.plan(id, spec, { prune: values.prune });
        if (sub === "plan" || !p.changes.length) {
          return out(p, () => {
            if (!p.changes.length) console.log(`No changes: ${id} already matches ${file}.`);
            else {
              console.log(`Pushing ${file} would:`);
              show(p.summary);
            }
            if (p.unmanaged.length) console.log(`\nIn the project but not in the file (kept${values.prune ? "" : "; --prune deletes the empty ones"}): ${p.unmanaged.map((u) => `${u.type} "${u.name}"`).join(", ")}`);
          });
        }
        if (!json) {
          console.log(`Pushing ${file} to ${id} will:`);
          show(p.summary);
        }
        if (!values.yes) {
          if (!process.stdin.isTTY) throw new CliError("Not a terminal: add --yes to push without asking.");
          if (!/^y/i.test(await ask(`Apply ${p.changes.length} change(s)? [y/N] `))) return console.log("Nothing changed.");
        }
        const r = await c.config.apply(id, spec, { prune: values.prune, expectedPlan: p.hash, source: "cli" });
        out(r, () => {
          if (r.applied.length) {
            console.log(`${r.status === "applied" ? "Done" : "Partly done"} (revision ${r.revision}):`);
            show(r.applied);
          }
          if (r.skipped.length) {
            console.log("Skipped:");
            show(r.skipped);
          }
          if (r.error) console.log(`Stopped at ${r.error.change ?? "a change"}: ${r.error.message}`);
        });
        if (r.status === "failed" || r.status === "partial") process.exitCode = 1;
        return;
      }
      if (sub === "history") {
        const spec = existsSync(file) ? readSpec() : undefined;
        const list = await c.config.revisions(projectOf(spec));
        return out(list, () => table(list.map((r) => ({ id: r.id, when: r.created_at, status: r.status, source: r.source, changes: r.changes.length })), ["id", "when", "status", "source", "changes"]));
      }
      if (sub === "revert") {
        const spec = existsSync(file) ? readSpec() : undefined;
        const id = values.project ?? (typeof spec?.project === "string" ? spec.project : undefined);
        if (!id) throw new CliError("Which project? Run it next to vybase.config.json or pass --project.");
        const rev = need(rest[0], "revision-id (see `vybase config history`)");
        if (!values.yes && process.stdin.isTTY && !/^y/i.test(await ask(`Put ${id} back as it was before ${rev}? [y/N] `))) return;
        const r = await c.config.revert(id, rev);
        return out(r, () => (r.applied.length ? (console.log(`Reverted (revision ${r.revision}):`), show(r.applied)) : console.log("Nothing to revert.")));
      }
      throw new CliError("Use: vybase config pull | plan | push | history | revert");
    }
    case "db": {
      const c = await client();
      const file = values.file ?? "vybase.config.json";
      const fromFile = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { project?: string }).project : undefined;
      const project = () => values.project ?? fromFile ?? need(undefined, "--project <id> (or run it next to vybase.config.json)");
      const dir = values.dir ?? path.join("vybase", "migrations");
      const files = () => (existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".sql")).sort((a, b) => a.localeCompare(b, "en", { numeric: true })) : []);
      if (sub === "status" || !sub) {
        const s = await c.sql.status(project());
        return out(s, () => {
          if (!s.enabled) return console.log("The SQL database is off. Turn it on with `vybase db enable`.");
          console.log(`Database   ${s.database.name}${s.database.read_only ? "  (read-only: over the plan's size)" : ""}`);
          console.log(`Size       ${(s.database.size_bytes / 1024 / 1024).toFixed(1)} MB of ${Math.round(s.limit_bytes / 1024 / 1024)} MB`);
          console.log(`Tables     ${s.database.tables}`);
          if (s.connection_template) console.log(`Connect    ${s.connection_template}`);
        });
      }
      if (sub === "enable") {
        const r = await c.sql.enable(project());
        return out(r, () => {
          console.log(`SQL database ${r.database} is on.`);
          if (r.connection_string) console.log(`Connection string (shown once; keep it secret):\n  ${r.connection_string}`);
        });
      }
      if (sub === "new") {
        const name = need(rest[0], "a name, like add_orders")
          .toLowerCase()
          .replace(/[^a-z0-9_]+/g, "_")
          .replace(/^_+|_+$/g, "");
        const n = files().reduce((m, f2) => Math.max(m, Number(/^(\d+)/.exec(f2)?.[1] ?? 0)), 0) + 1;
        await mkdir(dir, { recursive: true });
        const f = path.join(dir, `${String(n).padStart(3, "0")}_${name}.sql`);
        await writeFile(f, `-- ${name.replace(/_/g, " ")}\n`);
        return out({ file: f }, () => console.log(`Created ${f}. Write the SQL, then \`vybase db migrate\`.`));
      }
      if (sub === "migrate") {
        const list = files();
        if (!list.length) throw new CliError(`No .sql files in ${dir}. Create one with \`vybase db new create_todos\`.`);
        const migrations = list.map((f) => ({ name: f, sql: readFileSync(path.join(dir, f), "utf8") }));
        const r = await c.sql.migrate(project(), migrations, { dryRun: values["dry-run"] });
        return out(r, () => {
          if (values["dry-run"]) return console.log(r.pending.length ? `Would apply:\n${r.pending.map((x) => `  ${x}`).join("\n")}` : "Nothing to apply: the database is up to date.");
          console.log(r.applied.length ? `Applied:\n${r.applied.map((x) => `  ${x}`).join("\n")}` : "Nothing to apply: the database is up to date.");
        });
      }
      if (sub === "query") {
        const text = need(rest[0], "the SQL, in quotes");
        let r;
        try {
          r = await c.sql.query(project(), text);
        } catch (e) {
          if (!(e instanceof VybaseApiError) || e.code !== "sql_confirm_needed") throw e;
          if (!values.yes) {
            if (!process.stdin.isTTY) throw new CliError(`${e.message} Add --yes to run it anyway.`);
            if (!/^y/i.test(await ask(`${e.message} Run it? [y/N] `))) return console.log("Nothing ran.");
          }
          r = await c.sql.query(project(), text, { confirm: true });
        }
        const res = r;
        return out(res, () => {
          for (const x of res.results) {
            if (x.fields.length)
              table(
                x.rows.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "")]))),
                x.fields.map((f) => f.name),
              );
            else console.log(`${x.command}${x.row_count !== null ? ` ${x.row_count}` : ""}`);
          }
          console.log(`(${res.ms} ms)`);
        });
      }
      if (sub === "password") {
        if (!values.yes && process.stdin.isTTY && !/^y/i.test(await ask("Make a new password? Tools using the old one stop connecting. [y/N] "))) return;
        const r = await c.sql.resetPassword(project());
        return out(r, () => console.log(`New connection string (shown once; keep it secret):\n  ${r.connection_string}`));
      }
      if (sub === "testdata") {
        const col = need(rest[0], "a collection, like orders");
        if (values.remove) {
          const r2 = await c.database.removeTestData(project(), col);
          return out(r2, () => console.log(`Removed ${r2.removed} test document(s) from ${col}. Real ones are untouched.`));
        }
        const r = await c.database.addTestData(project(), col, { count: values.count ? Number(values.count) : 20 });
        return out(r, () => {
          console.log(`Added ${r.added} test document(s) to ${col}, for example:`);
          for (const d of r.sample) console.log(`  ${JSON.stringify(d)}`);
          console.log(`Take them out again with \`vybase db testdata ${col} --remove\`.`);
        });
      }
      throw new CliError("Use: vybase db status | enable | new | migrate | query | password | testdata");
    }
    case "export": {
      const c = await client();
      const project = need(sub ?? values.project, "the project id: vybase export <project-id>");
      const r = await c.exportAll(project);
      const file = values.out ?? r.filename;
      await writeFile(file, r.bytes);
      return out({ file, bytes: r.bytes.length }, () => console.log(`Saved ${file} (${(r.bytes.length / 1024 / 1024).toFixed(1)} MB). Open formats only: see README.txt inside.`));
    }
    case "import": {
      const c = await client();
      const source = sub;
      if (source !== "firebase" && source !== "supabase") throw new CliError("Use: vybase import firebase|supabase --project <id> [--users users.json] [--data <folder>]");
      const project = need(values.project, "--project <id>");
      const readJson2 = (f: string) => {
        try {
          return JSON.parse(readFileSync(f, "utf8")) as unknown;
        } catch (e) {
          throw new CliError(`Can't read ${f}: ${(e as Error).message}`);
        }
      };
      if (!values.users && !values.data) throw new CliError("Give --users <file> (people), --data <folder> (collections), or both.");
      if (values.users) {
        const raw = readJson2(values.users) as { users?: unknown[] } | unknown[];
        const users = Array.isArray(raw) ? raw : (raw.users ?? []);
        let hash: { signer_key: string; salt_separator: string; rounds: number; mem_cost: number } | undefined;
        if (source === "firebase" && values["hash-config"]) {
          const h = readJson2(values["hash-config"]) as Record<string, unknown>;
          hash = {
            signer_key: String(h.signer_key ?? h.base64_signer_key ?? ""),
            salt_separator: String(h.salt_separator ?? h.base64_salt_separator ?? ""),
            rounds: Number(h.rounds),
            mem_cost: Number(h.mem_cost ?? h.memCost),
          };
        }
        if (source === "firebase" && !hash && users.some((u) => (u as { passwordHash?: unknown }).passwordHash))
          throw new CliError("These users have passwords. Add --hash-config hash.json with Firebase's password hash parameters (Authentication → ⋮ → Password hash parameters), so they keep them.");
        let imported = 0;
        let withPassword = 0;
        const skipped: { id: string; reason: string }[] = [];
        for (let i = 0; i < users.length; i += 500) {
          const r = await c.imports.users(project, source, users.slice(i, i + 500), hash);
          imported += r.imported;
          withPassword += r.with_password;
          skipped.push(...r.skipped);
          if (!values.json) process.stdout.write(`\rUsers: ${Math.min(i + 500, users.length)} of ${users.length}`);
        }
        if (!values.json) process.stdout.write("\n");
        out({ users: { imported, with_password: withPassword, skipped } }, () => {
          console.log(`Moved ${imported} user(s); ${withPassword} keep their password and sign in as before.`);
          if (skipped.length) {
            console.log(`Skipped ${skipped.length}:`);
            for (const s of skipped.slice(0, 20)) console.log(`  ${s.id}: ${s.reason}`);
            if (skipped.length > 20) console.log(`  … and ${skipped.length - 20} more (--json shows all)`);
          }
        });
      }
      if (values.data) {
        const ownerField = values["owner-field"] ?? (source === "firebase" ? "uid" : "user_id");
        const files = readdirSync(values.data)
          .filter((f) => f.endsWith(".json"))
          .sort();
        if (!files.length) throw new CliError(`No .json files in ${values.data}. Put one file per collection, like orders.json.`);
        const results: Record<string, { imported: number; with_owner: number }> = {};
        for (const f of files) {
          const name = f.replace(/\.json$/, "");
          const raw = readJson2(path.join(values.data, f));
          const docs = Array.isArray(raw) ? raw : Object.entries(raw as Record<string, Record<string, unknown>>).map(([id, d]) => ({ id, ...d }));
          const total = { imported: 0, with_owner: 0 };
          let part: unknown[] = [];
          let size = 0;
          const flush = async () => {
            if (!part.length) return;
            const r = await c.imports.documents(project, name, part, { ownerField });
            total.imported += r.imported;
            total.with_owner += r.with_owner;
            part = [];
            size = 0;
          };
          for (const d of docs) {
            const n = JSON.stringify(d).length;
            if (size + n > 4 * 1024 * 1024) await flush();
            part.push(d);
            size += n;
          }
          await flush();
          results[name] = total;
        }
        out({ data: results }, () => {
          for (const [name, r] of Object.entries(results)) console.log(`${name}: ${r.imported} document(s), ${r.with_owner} with their owner (from "${ownerField}")`);
        });
      }
      return;
    }
    case "branch":
    case "branches": {
      const c = await client();
      const file = values.file ?? "vybase.config.json";
      const fromFile = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { project?: string }).project : undefined;
      const project = values.project ?? fromFile ?? need(undefined, "--project <id> (or run it next to vybase.config.json)");
      const readSeed2 = (explicit?: string) => {
        const jsonFile = explicit ?? path.join("vybase", "seed.json");
        const sqlFile = path.join("vybase", "seed.sql");
        const seed: { collections?: unknown; sql?: string } = {};
        if (existsSync(jsonFile)) {
          const raw = JSON.parse(readFileSync(jsonFile, "utf8")) as { collections?: unknown; sql?: string };
          if (raw.collections || typeof raw.sql === "string") Object.assign(seed, raw);
          else seed.collections = raw;
        } else if (explicit) throw new CliError(`${explicit} doesn't exist.`);
        if (!seed.sql && existsSync(sqlFile)) seed.sql = readFileSync(sqlFile, "utf8");
        return seed.collections || seed.sql ? seed : undefined;
      };
      if (sub === "list" || !sub) {
        const r = await c.branches.list(project);
        return out(r, () => {
          if (!r.branches.length) return console.log(r.limit ? `No branches yet (your plan allows ${r.limit}). Make one with \`vybase branch create dev\`.` : "Branches are on the Pro plan.");
          table(
            r.branches.map((b) => ({ name: b.name, project: b.id, sql: b.sql ? "yes" : "no", created: b.created_at.slice(0, 10) })),
            ["name", "project", "sql", "created"],
          );
          console.log(`${r.branches.length} of ${r.limit}`);
        });
      }
      if (sub === "create") {
        const name = need(rest[0], "a name, like dev or new-checkout");
        const seed = readSeed2(values.seed);
        const r = await c.branches.create(project, name, seed);
        return out(r, () => {
          console.log(`Branch "${r.branch.name}" is ready: project ${r.branch.id}`);
          console.log(`  Copied: ${r.copied.config_changes} config change(s), ${r.copied.functions} function(s), ${r.copied.sql_tables} SQL table(s), ${r.copied.sql_migrations} migration(s)`);
          if (r.seeded.documents || r.seeded.sql_statements) console.log(`  Test data: ${r.seeded.documents} document(s), ${r.seeded.sql_statements} SQL statement(s)`);
          console.log(`  Publishable key  ${r.keys.publishable}`);
          console.log(`  Secret key       ${r.keys.secret}   (shown once; keep it secret)`);
          if (r.sql_password) console.log(`  SQL password     ${r.sql_password}   (shown once)`);
          for (const w of r.warnings) console.log(`  ! ${w}`);
          console.log(`Point your app at it with these keys; \`vybase branch merge ${r.branch.name}\` brings the changes back.`);
        });
      }
      if (sub === "seed") {
        const name = need(rest[0], "the branch name");
        const seed = readSeed2(values.seed);
        if (!seed) throw new CliError("No test data: write vybase/seed.json or vybase/seed.sql, or pass --seed <file>.");
        const r = await c.branches.seed(project, name, seed);
        return out(r, () => console.log(`Loaded ${r.documents} document(s) and ${r.sql_statements} SQL statement(s) into "${name}".`));
      }
      if (sub === "merge") {
        const name = need(rest[0], "the branch name");
        const preview = await c.branches.merge(project, name, { prune: values.prune });
        if (json && !values.yes) return out(preview, () => undefined);
        if (!json) {
          if (!preview.summary.length) console.log("Nothing to merge: the project already matches the branch.");
          else console.log(`Merging "${name}" into the project:\n${preview.summary.map((x) => `  ${x}`).join("\n")}`);
          for (const w of preview.warnings) console.log(`  ! ${w}`);
        }
        if (!preview.summary.length) return;
        if (!values.yes) {
          if (!process.stdin.isTTY) throw new CliError("Add --yes to merge.");
          if (!/^y/i.test(await ask("Apply these changes to the project? [y/N] "))) return console.log("Nothing changed.");
        }
        const r = await c.branches.merge(project, name, { apply: true, prune: values.prune });
        return out(r, () => console.log(`Merged:\n${(r.done ?? []).map((x) => `  ${x}`).join("\n")}`));
      }
      if (sub === "delete") {
        const name = need(rest[0], "the branch name");
        if (!values.yes && process.stdin.isTTY && !/^y/i.test(await ask(`Delete the branch "${name}" and all its data? [y/N] `))) return;
        await c.branches.delete(project, name);
        return out({ deleted: name }, () => console.log(`Deleted the branch "${name}".`));
      }
      throw new CliError("Use: vybase branch list | create | seed | merge | delete");
    }
    case "types":
    case "check": {
      const c = await client();
      const file = values.file ?? "vybase.config.json";
      const fromFile = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { project?: string }).project : undefined;
      const id = values.project ?? fromFile ?? need(sub, "project-id (or run it next to vybase.config.json, or --project)");
      if (cmd === "types") {
        const r2 = await c.config.types(id);
        const outFile = values.out ?? r2.file;
        await writeFile(outFile, r2.types);
        return out(r2, () => console.log(`Wrote ${outFile}. Use it as: zyv.db.from("orders").insert<Orders>({ … })`));
      }
      const r = await c.advisor(id);
      out(r, () => {
        if (!r.findings.length) return console.log("No problems found.");
        for (const f of r.findings) console.log(`[${f.level.toUpperCase()}] ${f.title}\n  Why: ${f.detail}\n  Fix: ${f.fix}\n`);
        console.log(`${r.counts.error} error(s), ${r.counts.warn} warning(s), ${r.counts.info} note(s).`);
      });
      if (r.counts.error) process.exitCode = 1;
      return;
    }
    case "logs": {
      const c = await client();
      const id = need(sub, "project-id");
      const events = await c.logs(id, { event: values.event, limit: values.limit ? Number(values.limit) : 50 });
      return out(events, () => table(events.map((e) => ({ ...e, detail: JSON.stringify(e.detail) })) as never, ["created_at", "event", "user_id", "ip", "detail"]));
    }
    case "deploy": {
      const c = await client();
      const cwd = process.cwd();
      const { dir, guessed } = findOutputDir(cwd, sub);
      if (guessed && dir === cwd && existsSync(path.join(cwd, "package.json")) && !existsSync(path.join(cwd, "index.html"))) {
        throw new CliError("No built site found (dist/, build/, out/ …). Run your build first, e.g. `npm run build`, or pass the folder: vybase deploy dist");
      }
      if (!existsSync(path.join(dir, "index.html"))) {
        const found: string[] = [];
        const look = (d2: string, depthLeft: number) => {
          if (depthLeft < 0 || found.length >= 5) return;
          for (const e of readdirSync(d2, { withFileTypes: true })) {
            if (!e.isDirectory() || e.name === "node_modules" || e.name.startsWith(".")) continue;
            const sub2 = path.join(d2, e.name);
            if (existsSync(path.join(sub2, "index.html")) && !existsSync(path.join(sub2, "package.json"))) found.push(path.relative(cwd, sub2) || ".");
            look(sub2, depthLeft - 1);
          }
        };
        look(dir, 2);
        const isAndroid = ["build.gradle", "build.gradle.kts", "gradlew", "app/src/main/AndroidManifest.xml"].some((f) => existsSync(path.join(dir, f)));
        throw new CliError(
          isAndroid
            ? "This is an Android app, not a website. Vybase hosts websites (for Flutter: flutter build web, then vybase deploy build/web)."
            : found.length
              ? `There's no index.html in ${path.relative(cwd, dir) || "this folder"}. Your website is probably in:\n${found.map((f) => `  vybase deploy ${f}`).join("\n")}`
              : `There's no index.html in ${path.relative(cwd, dir) || "this folder"}. Build your site first (e.g. npm run build) and deploy the folder it makes.`,
        );
      }
      const site = values.site ?? (await linkedSite(cwd)) ?? (await pickSite(c, values.project));
      const files = await collectSiteFiles(dir);
      const total = files.reduce((n, f) => n + f.bytes.length, 0);
      const target = values.preview || values.branch ? "preview" : "production";
      const branch = values.branch ?? (target === "preview" ? gitBranch() : undefined);
      if (!json) console.log(`Deploying ${files.length} files (${(total / 1048576).toFixed(1)} MB) from ${path.relative(cwd, dir) || "."} to ${site}${target === "preview" ? ` (preview${branch ? `: ${branch}` : ""})` : ""}…`);
      const d = await c.deploy(site, files, {
        target,
        branch,
        message: values.message ?? gitMessage(),
        source: "cli",
        onProgress: (done, all) => {
          if (!json && all > 0 && process.stdout.isTTY) process.stdout.write(`\r  uploaded ${done}/${all} new files`);
        },
      });
      if (!json && process.stdout.isTTY) process.stdout.write("\n");
      await linkSite(cwd, site);
      return out(d, () => {
        console.log(`\n✔ ${target === "production" ? "Live" : "Preview ready"}: ${target === "production" ? d.urls.production : (d.urls.branch ?? d.urls.deployment)}`);
        if (d.urls.deployment) console.log(`  This exact version: ${d.urls.deployment}`);
        console.log(`  Deployment ${d.id}`);
      });
    }
    case "sites": {
      const c = await client();
      if (sub === "list" || !sub) {
        const list = await c.sites.list(need(rest[0] ?? values.project, "project-id"));
        return out(list, () => table(list.map((s) => ({ name: s.name, url: s.urls.production, live: s.production?.id ?? "—" })) as never, ["name", "url", "live"]));
      }
      if (sub === "create") {
        const s = await c.sites.create(need(rest[0], "project-id"), need(rest[1], "name"));
        await linkSite(process.cwd(), s.name);
        return out(s, () => console.log(`Created ${s.urls.production}\nDeploy with: vybase deploy`));
      }
      throw new CliError(`Unknown: sites ${sub}`);
    }
    case "deployments": {
      const c = await client();
      const list = await c.sites.deployments(need(sub ?? values.site, "site"));
      return out(list, () =>
        table(list.map((d) => ({ id: d.id, live: d.is_production ? "●" : "", target: d.target, branch: d.branch, status: d.status, files: d.file_count, created_at: d.created_at })) as never, [
          "id",
          "live",
          "target",
          "branch",
          "status",
          "files",
          "created_at",
        ]),
      );
    }
    case "rollback": {
      const c = await client();
      const d = await c.sites.promote(need(sub, "site"), need(rest[0], "deployment-id"));
      return out(d, () => console.log(`✔ ${d.id} is live again at ${d.urls.production}`));
    }
    case "domains": {
      const c = await client();
      if (sub !== "add") throw new CliError("Usage: vybase domains add <site> <example.com>");
      const r = await c.sites.addDomain(need(rest[0], "site"), need(rest[1], "domain"));
      return out(r, () => {
        console.log(`Added. At your domain's DNS provider, create:`);
        console.log(`  CNAME  ${rest[1]}  →  ${r.cname_target}   (for a root domain use ALIAS/ANAME or "CNAME flattening")`);
        console.log(`Then check it in the console (Sites → Domains). HTTPS turns on by itself once the DNS is right.`);
      });
    }
    default:
      throw new CliError(`Unknown command "${cmd}". Run vybase --help.`);
  }
}

function need(v: string | undefined, name: string): string {
  if (!v) throw new CliError(`Missing <${name}>. Run vybase --help.`);
  return v;
}

const LINK_FILE = ".vybase/site.json";

async function linkedSite(cwd: string): Promise<string | null> {
  try {
    return (JSON.parse(await readFile(path.join(cwd, LINK_FILE), "utf8")) as { site?: string }).site ?? null;
  } catch {
    return null;
  }
}

async function linkSite(cwd: string, site: string) {
  await mkdir(path.join(cwd, ".vybase"), { recursive: true });
  await writeFile(path.join(cwd, LINK_FILE), JSON.stringify({ site }, null, 2) + "\n");
  const gi = path.join(cwd, ".gitignore");
  if (existsSync(gi) && !readFileSync(gi, "utf8").includes(".vybase")) await appendFile(gi, "\n.vybase\n");
}

async function pickSite(c: ManagementClient, projectHint?: string): Promise<string> {
  if (!process.stdin.isTTY) throw new CliError("Which site? Pass --site <name> (or create one: vybase sites create <project-id> <name>).");
  const projects = await c.projects.list();
  if (!projects.length) throw new CliError("Create a project first: vybase projects create <name>");
  const project = projectHint ?? (projects.length === 1 ? projects[0]!.id : null) ?? (() => {
    projects.forEach((p, i) => console.log(`  ${i + 1}) ${p.name}  ${p.id}`));
    return "";
  })();
  const pid = project || projects[Number(await ask("Project: ")) - 1]?.id;
  if (!pid) throw new CliError("No project chosen.");
  const sites = await c.sites.list(pid);
  sites.forEach((s, i) => console.log(`  ${i + 1}) ${s.name}  ${s.urls.production}`));
  console.log(`  ${sites.length + 1}) New site`);
  const n = Number(await ask("Site: "));
  if (n >= 1 && n <= sites.length) return sites[n - 1]!.name;
  const name = await ask("Name for the new site (becomes <name>.zyvraone.site): ");
  return (await c.sites.create(pid, name)).name;
}

function git(args: string[]): string | undefined {
  try {
    return execFileSync("git", args, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim() || undefined;
  } catch {
    return undefined;
  }
}
const gitBranch = () => git(["rev-parse", "--abbrev-ref", "HEAD"]);
const gitMessage = () => git(["log", "-1", "--pretty=%s"])?.slice(0, 300);

function detectFramework(): string {
  try {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (deps.next) return "next";
    if (deps.nuxt) return "nuxt";
    if (deps.expo) return "expo";
    if (deps.astro) return "astro";
    if (deps["@sveltejs/kit"]) return "sveltekit";
    if (deps.vite) return "vite";
  } catch {
    /* no package.json here */
  }
  return "node";
}

main(process.argv.slice(2)).catch((e) => {
  if (e instanceof CliError || e instanceof FnError) console.error(`Error: ${e.message}`);
  else if (e instanceof VybaseApiError) console.error(`Error (${e.code}): ${e.message}`);
  else console.error(e);
  process.exit(1);
});
