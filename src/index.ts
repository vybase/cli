#!/usr/bin/env node
import { chmod, mkdir, readFile, writeFile, appendFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { createManagementClient, envLines, VybaseApiError, type ManagementClient } from "./management/index.js";
import { collectSiteFiles, findOutputDir } from "./management/node.js";

const DEFAULT_API = "https://auth.zyvraone.site";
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

Hosting
  deploy [folder] [--site <name>] [--project <id>] [--preview] [--branch <b>] [--message <m>]
                                                  Upload a built site (dist/, build/, out/ … found automatically)
  sites list <project-id>                         Your sites and their live URLs
  sites create <project-id> <name>                Create <name>.zyvraone.site
  deployments <site>                              Recent deployments of a site
  rollback <site> <deployment-id>                 Make an older deployment live again (instant)
  domains add <site> <example.com>                Connect your own domain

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
      branch: { type: "string" },
      message: { type: "string" },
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
          "id", "live", "target", "branch", "status", "files", "created_at",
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

// ---- hosting helpers ---------------------------------------------------------------------------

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
  if (e instanceof CliError) console.error(`Error: ${e.message}`);
  else if (e instanceof VybaseApiError) console.error(`Error (${e.code}): ${e.message}`);
  else console.error(e);
  process.exit(1);
});
