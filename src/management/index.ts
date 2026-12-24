/** Client for the Vybase platform API, authenticated with a personal access token (zyv_pat_…). */

export class VybaseApiError extends Error {
  constructor(public code: string, message: string, public status: number) {
    super(message);
  }
}

export interface Project {
  id: string;
  name: string;
  created_at: string;
  user_count?: number;
}
export interface ApiKey {
  id: string;
  kind: "publishable" | "secret";
  prefix: string;
  value: string | null;
  created_at: string;
}
export interface ProjectUser {
  id: string;
  email: string | null;
  email_verified: boolean;
  phone: string | null;
  providers: string[];
  banned: boolean;
  created_at: string;
  last_sign_in_at: string | null;
  metadata: Record<string, unknown>;
}
export type AuthSettings = Record<string, unknown>;

export interface SiteUrls {
  production: string;
  deployment?: string;
  branch?: string;
}
export interface Deployment {
  id: string;
  status: "uploading" | "ready" | "failed";
  target: "production" | "preview";
  branch: string | null;
  source: string;
  message: string | null;
  file_count: number;
  bytes: number;
  error: string | null;
  is_production: boolean;
  created_at: string;
  urls: SiteUrls;
}
export interface Site {
  id: string;
  project_id: string;
  name: string;
  password_protected: boolean;
  spa: boolean;
  urls: SiteUrls;
  production: Deployment | null;
  created_at: string;
}
/** One file to deploy: its path inside the site ("index.html", "assets/app.js") and its bytes. */
export interface DeployFile {
  path: string;
  bytes: Uint8Array;
}

export interface FunctionInfo {
  name: string;
  url: string;
  access: string;
  version?: number | null;
  calls_24h: number;
  errors_24h: number;
  paused?: boolean;
}
export interface FunctionDeployment {
  id: string;
  version: number;
  active?: boolean;
  created_at: string;
  via: string;
  message: string | null;
}
export interface FunctionLogLine {
  level: string;
  msg: string;
}
export interface FunctionInvocation {
  id: string;
  created_at: string;
  function: string;
  trigger: string;
  method?: string | null;
  path?: string | null;
  status?: number | null;
  outcome: string;
  duration_ms: number;
  error?: string | null;
  logs?: FunctionLogLine[];
}
export interface FunctionTemplate {
  id: string;
  code: string;
  setup?: string;
}
export interface FunctionSecret {
  name: string;
  digest: string;
  updated_at: string;
}
export interface ConfigPlan {
  hash: string;
  changes: unknown[];
  summary: string[];
  unmanaged: { type: string; name: string }[];
}
export interface ConfigApplyResult {
  status: string;
  revision: string;
  applied: string[];
  skipped: string[];
  error?: { change?: string; message: string };
}
export interface ConfigRevision {
  id: string;
  created_at: string;
  status: string;
  source: string;
  changes: unknown[];
}
export interface SqlStatus {
  enabled: boolean;
  database: { name: string; read_only?: boolean; size_bytes: number; tables: number };
  limit_bytes: number;
  connection_template?: string;
}
export interface SqlQueryResult {
  results: { fields: { name: string }[]; rows: Record<string, unknown>[]; command: string; row_count: number | null }[];
  ms: number;
}
export interface AdvisorFinding {
  level: string;
  title: string;
  detail: string;
  fix: string;
}
export interface BranchInfo {
  name: string;
  id: string;
  sql?: boolean;
  created_at: string;
}

function qs(params: Record<string, unknown>): string {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : "";
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function createManagementClient(opts: { url: string; token: string; fetch?: typeof fetch }) {
  const base = opts.url.replace(/\/+$/, "");
  const doFetch = opts.fetch ?? fetch;

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(`${base}/v1/platform${path}`, {
        method,
        headers: { authorization: `Bearer ${opts.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new VybaseApiError("network_error", `Can't reach ${base}: ${(e as Error).message}`, 0);
    }
    if (res.status === 204) return undefined as T;
    const json = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
    if (!res.ok) throw new VybaseApiError(json?.error?.code ?? "http_error", json?.error?.message ?? res.statusText, res.status);
    return json as T;
  }

  const enc = encodeURIComponent;
  return {
    url: base,
    me: () => call<{ user: { id: string; email: string; metadata: Record<string, unknown> } }>("GET", "/me").then((r) => r.user),
    projects: {
      list: () => call<{ projects: Project[] }>("GET", "/projects").then((r) => r.projects),
      get: (id: string) => call<{ project: Project }>("GET", `/projects/${enc(id)}`).then((r) => r.project),
      create: (name: string) => call<{ project: Project; keys: { publishable: string; secret: string } }>("POST", "/projects", { name }),
      rename: (id: string, name: string) => call<{ project: Project }>("PATCH", `/projects/${enc(id)}`, { name }).then((r) => r.project),
    },
    /** Config as code: pull the project as vybase.config.json, plan the changes a file would make, apply them. */
    config: {
      get: (projectId: string) => call<{ config: Record<string, unknown> }>("GET", `/projects/${enc(projectId)}/config`).then((r) => r.config),
      plan: (projectId: string, config: unknown, planOpts: { prune?: boolean } = {}) =>
        call<ConfigPlan>("POST", `/projects/${enc(projectId)}/config/plan`, { config, prune: !!planOpts.prune }),
      apply: (projectId: string, config: unknown, applyOpts: { prune?: boolean; expectedPlan?: string; source?: string } = {}) =>
        call<ConfigApplyResult>("POST", `/projects/${enc(projectId)}/config/apply`, {
          config,
          prune: !!applyOpts.prune,
          expected_plan: applyOpts.expectedPlan,
          source: applyOpts.source ?? "api",
        }),
      revisions: (projectId: string) => call<{ revisions: ConfigRevision[] }>("GET", `/projects/${enc(projectId)}/config/revisions`).then((r) => r.revisions),
      /** TypeScript types for the project's collections (save as vybase.d.ts). */
      types: (projectId: string) => call<{ file: string; types: string }>("GET", `/projects/${enc(projectId)}/config/types`),
      revert: (projectId: string, revisionId: string) =>
        call<ConfigApplyResult>("POST", `/projects/${enc(projectId)}/config/revisions/${enc(revisionId)}/revert`),
    },
    /** Vybase Functions: server code, its versions, logs, secrets, schedules and triggers. */
    functions: {
      list: (projectId: string) => call<{ functions: FunctionInfo[] }>("GET", `/projects/${enc(projectId)}/functions`),
      get: (projectId: string, name: string) =>
        call<{ function: FunctionInfo; deployments: FunctionDeployment[] }>("GET", `/projects/${enc(projectId)}/functions/${enc(name)}`),
      /** A new function: from source files, a CLI bundle or a template (default "hello"). */
      create: (projectId: string, body: Record<string, unknown>) =>
        call<{ function: FunctionInfo }>("POST", `/projects/${enc(projectId)}/functions`, body).then((r) => r.function),
      update: (projectId: string, name: string, patch: Record<string, unknown>) =>
        call<{ function: FunctionInfo }>("PATCH", `/projects/${enc(projectId)}/functions/${enc(name)}`, patch).then((r) => r.function),
      deploy: (projectId: string, name: string, body: Record<string, unknown>) =>
        call<{ deployment: FunctionDeployment; function: FunctionInfo }>("POST", `/projects/${enc(projectId)}/functions/${enc(name)}/deployments`, body),
      source: (projectId: string, name: string, deploymentId?: string) =>
        call<unknown>("GET", `/projects/${enc(projectId)}/functions/${enc(name)}/source${deploymentId ? `?deployment=${enc(deploymentId)}` : ""}`),
      rollback: (projectId: string, name: string, deploymentId: string) =>
        call<{ function: FunctionInfo }>("POST", `/projects/${enc(projectId)}/functions/${enc(name)}/rollback`, { deployment_id: deploymentId }).then((r) => r.function),
      pause: (projectId: string, name: string) =>
        call<{ function: FunctionInfo }>("POST", `/projects/${enc(projectId)}/functions/${enc(name)}/pause`).then((r) => r.function),
      resume: (projectId: string, name: string) =>
        call<{ function: FunctionInfo }>("POST", `/projects/${enc(projectId)}/functions/${enc(name)}/resume`).then((r) => r.function),
      delete: (projectId: string, name: string) => call<void>("DELETE", `/projects/${enc(projectId)}/functions/${enc(name)}`),
      /** Calls it as the project's server and waits for its logs. */
      invoke: (projectId: string, name: string, req: Record<string, unknown> = {}) =>
        call<{
          ok: boolean;
          status: number;
          duration_ms: number;
          cold_start?: boolean;
          body?: string;
          logs: FunctionLogLine[];
          error?: { code: string; message: string };
        }>("POST", `/projects/${enc(projectId)}/functions/${enc(name)}/invoke`, req),
      logs: (projectId: string, q: { name?: string; errorsOnly?: boolean; before?: string; limit?: number; logs?: boolean } = {}) => {
        const qs2 = new URLSearchParams();
        if (q.name) qs2.set("function", q.name);
        if (q.errorsOnly) qs2.set("outcome", "error");
        if (q.before) qs2.set("before", q.before);
        if (q.limit) qs2.set("limit", String(q.limit));
        if (q.logs !== false) qs2.set("logs", "true");
        return call<{ invocations: FunctionInvocation[]; kept_days: number }>("GET", `/projects/${enc(projectId)}/functions/logs?${qs2}`);
      },
      templates: (projectId: string) => call<{ templates: FunctionTemplate[] }>("GET", `/projects/${enc(projectId)}/functions/templates`).then((r) => r.templates),
      secrets: {
        list: (projectId: string) => call<{ secrets: FunctionSecret[] }>("GET", `/projects/${enc(projectId)}/functions/secrets`).then((r) => r.secrets),
        set: (projectId: string, secrets: Record<string, string>) =>
          call<{ secrets: FunctionSecret[] }>("PUT", `/projects/${enc(projectId)}/functions/secrets`, { secrets }).then((r) => r.secrets),
        delete: (projectId: string, name: string) => call<void>("DELETE", `/projects/${enc(projectId)}/functions/secrets/${enc(name)}`),
      },
      addSchedule: (projectId: string, name: string, s: unknown) =>
        call<{ schedule: unknown }>("POST", `/projects/${enc(projectId)}/functions/${enc(name)}/schedules`, s).then((r) => r.schedule),
      addTrigger: (projectId: string, name: string, tr: unknown) =>
        call<{ trigger: unknown }>("POST", `/projects/${enc(projectId)}/functions/${enc(name)}/triggers`, tr).then((r) => r.trigger),
      setHooks: (projectId: string, hooks: unknown) => call<{ hooks: unknown }>("PUT", `/projects/${enc(projectId)}/functions/hooks`, hooks).then((r) => r.hooks),
    },
    /** The project's document database: history (Data Time Machine) and restores. */
    database: {
      history: (projectId: string, collection: string, histOpts: { doc?: string; limit?: number; before?: string } = {}) =>
        call<unknown>("GET", `/projects/${enc(projectId)}/database/collections/${enc(collection)}/history${qs({ doc: histOpts.doc, limit: histOpts.limit, before: histOpts.before })}`),
      restoreDocument: (projectId: string, collection: string, id: string, to: unknown) =>
        call<unknown>("POST", `/projects/${enc(projectId)}/database/collections/${enc(collection)}/documents/${enc(id)}/restore`, to),
      restoreCollection: (projectId: string, collection: string, at: string, restoreOpts: { dryRun?: boolean } = {}) =>
        call<unknown>("POST", `/projects/${enc(projectId)}/database/collections/${enc(collection)}/restore`, { at, dry_run: !!restoreOpts.dryRun }),
      addTestData: (projectId: string, collection: string, dataOpts: { count?: number } = {}) =>
        call<{ added: number; sample: unknown[] }>("POST", `/projects/${enc(projectId)}/database/collections/${enc(collection)}/test-data`, dataOpts),
      testData: (projectId: string, collection: string) => call<unknown>("GET", `/projects/${enc(projectId)}/database/collections/${enc(collection)}/test-data`),
      pages: {
        list: (projectId: string) => call<unknown>("GET", `/projects/${enc(projectId)}/database/pages`),
        create: (projectId: string, page: unknown) => call<{ page: unknown }>("POST", `/projects/${enc(projectId)}/database/pages`, page).then((r) => r.page),
        update: (projectId: string, id: string, patch: unknown) =>
          call<{ page: unknown }>("PATCH", `/projects/${enc(projectId)}/database/pages/${enc(id)}`, patch).then((r) => r.page),
        delete: (projectId: string, id: string) => call<void>("DELETE", `/projects/${enc(projectId)}/database/pages/${enc(id)}`),
      },
      removeTestData: (projectId: string, collection: string) =>
        call<{ removed: number }>("DELETE", `/projects/${enc(projectId)}/database/collections/${enc(collection)}/test-data`),
    },
    adminPanel: {
      get: (projectId: string) => call<{ panel: unknown }>("GET", `/projects/${enc(projectId)}/admin-panel`).then((r) => r.panel),
      set: (projectId: string, panel: unknown) => call<{ panel: unknown }>("PUT", `/projects/${enc(projectId)}/admin-panel`, panel).then((r) => r.panel),
      delete: (projectId: string) => call<void>("DELETE", `/projects/${enc(projectId)}/admin-panel`),
    },
    push: {
      get: (projectId: string) => call<unknown>("GET", `/projects/${enc(projectId)}/push`),
      send: (projectId: string, m: unknown) => call<unknown>("POST", `/projects/${enc(projectId)}/push/send`, m),
      getSend: (projectId: string, id: string) => call<unknown>("GET", `/projects/${enc(projectId)}/push/sends/${enc(id)}`),
      cancel: (projectId: string, id: string) => call<void>("DELETE", `/projects/${enc(projectId)}/push/sends/${enc(id)}`),
      setAndroid: (projectId: string, a: unknown) => call<unknown>("PUT", `/projects/${enc(projectId)}/push/android`, a),
    },
    analytics: {
      get: (projectId: string, days = 30) => call<unknown>("GET", `/projects/${enc(projectId)}/analytics?days=${days}`),
      setEnabled: (projectId: string, enabled: boolean) => call<unknown>("PUT", `/projects/${enc(projectId)}/analytics`, { enabled }),
    },
    imports: {
      users: (projectId: string, source: string, users: unknown[], hashConfig?: unknown) =>
        call<{ imported: number; with_password: number; skipped: { id: string; reason: string }[] }>("POST", `/projects/${enc(projectId)}/import/users`, {
          source,
          users,
          ...(hashConfig ? { hash_config: hashConfig } : {}),
        }),
      documents: async (projectId: string, collection: string, docs: unknown[], o: { ownerField?: string } = {}) => {
        const q = o.ownerField ? `?owner_field=${enc(o.ownerField)}` : "";
        let res: Response;
        try {
          res = await doFetch(`${base}/upload/database/${enc(projectId)}/${enc(collection)}${q}`, {
            method: "PUT",
            headers: { authorization: `Bearer ${opts.token}`, "content-type": "application/json" },
            body: JSON.stringify(docs),
          });
        } catch (e) {
          throw new VybaseApiError("network_error", `Can't reach ${base}: ${(e as Error).message}`, 0);
        }
        const json = (await res.json().catch(() => null)) as { error?: { code: string; message: string }; imported: number; with_owner: number } | null;
        if (!res.ok) throw new VybaseApiError(json?.error?.code ?? "http_error", json?.error?.message ?? res.statusText, res.status);
        return json as { imported: number; with_owner: number };
      },
    },
    /**
     * Everything in the project as one zip (owner only): users.json, database/<collection>.jsonl, sql/schema.sql and
     * data.sql, storage/<bucket>/…, functions/<name>/…, vybase.config.json and a README. Open formats only.
     */
    exportAll: async (projectId: string) => {
      let res: Response;
      try {
        res = await doFetch(`${base}/v1/platform/projects/${enc(projectId)}/export`, { headers: { authorization: `Bearer ${opts.token}` } });
      } catch (e) {
        throw new VybaseApiError("network_error", `Can't reach ${base}: ${(e as Error).message}`, 0);
      }
      if (!res.ok) {
        const json = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
        throw new VybaseApiError(json?.error?.code ?? "http_error", json?.error?.message ?? res.statusText, res.status);
      }
      const filename = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? `${projectId}.zip`;
      return { filename, bytes: new Uint8Array(await res.arrayBuffer()) };
    },
    sheets: {
      get: (projectId: string, collection: string) => call<unknown>("GET", `/projects/${enc(projectId)}/database/collections/${enc(collection)}/sheet`),
      link: (projectId: string, collection: string, o: { sheet: string; tab?: string | null; method: string; sheetDeletes?: boolean; auto?: boolean }) =>
        call<unknown>("PUT", `/projects/${enc(projectId)}/database/collections/${enc(collection)}/sheet`, {
          sheet: o.sheet,
          tab: o.tab ?? null,
          method: o.method,
          ...(o.sheetDeletes === undefined ? {} : { sheet_deletes: o.sheetDeletes }),
          ...(o.auto === undefined ? {} : { auto: o.auto }),
        }),
      sync: (projectId: string, collection: string) => call<unknown>("POST", `/projects/${enc(projectId)}/database/collections/${enc(collection)}/sheet/sync`),
      unlink: (projectId: string, collection: string) => call<void>("DELETE", `/projects/${enc(projectId)}/database/collections/${enc(collection)}/sheet`),
    },
    sql: {
      status: (projectId: string) => call<SqlStatus>("GET", `/projects/${enc(projectId)}/sql`),
      enable: (projectId: string) => call<{ database: string; connection_string?: string }>("POST", `/projects/${enc(projectId)}/sql`),
      migrate: (projectId: string, migrations: { name: string; sql: string }[], migrateOpts: { dryRun?: boolean } = {}) =>
        call<{ applied: string[]; pending: string[] }>("POST", `/projects/${enc(projectId)}/sql/migrations`, { migrations, dry_run: !!migrateOpts.dryRun }),
      migrations: (projectId: string) => call<{ migrations: unknown[] }>("GET", `/projects/${enc(projectId)}/sql/migrations`).then((r) => r.migrations),
      query: (projectId: string, sql: string, queryOpts: { confirm?: boolean } = {}) =>
        call<SqlQueryResult>("POST", `/projects/${enc(projectId)}/sql/query`, { sql, confirm: !!queryOpts.confirm }),
      resetPassword: (projectId: string) => call<{ connection_string: string }>("POST", `/projects/${enc(projectId)}/sql/password`),
    },
    branches: {
      list: (projectId: string) => call<{ branches: BranchInfo[]; limit: number }>("GET", `/projects/${enc(projectId)}/branches`),
      create: (projectId: string, name: string, seed?: unknown) =>
        call<{
          branch: BranchInfo;
          copied: { config_changes: number; functions: number; sql_tables: number; sql_migrations: number };
          seeded: { documents: number; sql_statements: number };
          keys: { publishable: string; secret: string };
          sql_password?: string;
          warnings: string[];
        }>("POST", `/projects/${enc(projectId)}/branches`, { name, ...(seed ? { seed } : {}) }),
      get: (projectId: string, name: string) => call<{ branch: BranchInfo }>("GET", `/projects/${enc(projectId)}/branches/${enc(name)}`).then((r) => r.branch),
      delete: (projectId: string, name: string) => call<void>("DELETE", `/projects/${enc(projectId)}/branches/${enc(name)}`),
      seed: (projectId: string, name: string, seed: unknown) =>
        call<{ seeded: { documents: number; sql_statements: number } }>("POST", `/projects/${enc(projectId)}/branches/${enc(name)}/seed`, seed).then((r) => r.seeded),
      merge: (projectId: string, name: string, mergeOpts: { apply?: boolean; prune?: boolean } = {}) =>
        call<{ summary: string[]; warnings: string[]; done?: string[] }>("POST", `/projects/${enc(projectId)}/branches/${enc(name)}/merge`, {
          apply: !!mergeOpts.apply,
          prune: !!mergeOpts.prune,
        }),
    },
    advisor: (projectId: string) =>
      call<{ findings: AdvisorFinding[]; counts: { error: number; warn: number; info: number } }>("GET", `/projects/${enc(projectId)}/advisor`),
    keys: (projectId: string) => call<{ keys: ApiKey[]; url: string }>("GET", `/projects/${enc(projectId)}/keys`),
    settings: {
      get: (projectId: string) => call<{ settings: AuthSettings; callback_url: string }>("GET", `/projects/${enc(projectId)}/auth/settings`),
      update: (projectId: string, patch: AuthSettings) =>
        call<{ settings: AuthSettings }>("PATCH", `/projects/${enc(projectId)}/auth/settings`, patch).then((r) => r.settings),
    },
    users: {
      list: (projectId: string, q: { q?: string; page?: number; perPage?: number } = {}) => {
        const qs2 = new URLSearchParams();
        if (q.q) qs2.set("q", q.q);
        if (q.page) qs2.set("page", String(q.page));
        if (q.perPage) qs2.set("per_page", String(q.perPage));
        return call<{ users: ProjectUser[]; total: number; page: number; per_page: number }>("GET", `/projects/${enc(projectId)}/users?${qs2}`);
      },
      create: (projectId: string, body: { email?: string; phone?: string; password?: string; email_confirmed?: boolean }) =>
        call<{ user: ProjectUser }>("POST", `/projects/${enc(projectId)}/users`, body).then((r) => r.user),
      update: (projectId: string, userId: string, body: { banned?: boolean; password?: string; metadata?: Record<string, unknown>; email_confirmed?: boolean }) =>
        call<{ user: ProjectUser }>("PATCH", `/projects/${enc(projectId)}/users/${enc(userId)}`, body).then((r) => r.user),
      delete: (projectId: string, userId: string) => call<void>("DELETE", `/projects/${enc(projectId)}/users/${enc(userId)}`),
    },
    stats: (projectId: string) =>
      call<{ totals: Record<string, number>; signups: { day: string; count: number }[]; methods: { method: string; count: number }[] }>(
        "GET",
        `/projects/${enc(projectId)}/stats`,
      ),
    sites: {
      list: (projectId: string) => call<{ sites: Site[] }>("GET", `/projects/${enc(projectId)}/sites`).then((r) => r.sites),
      get: (site: string) => call<{ site: Site; domains: unknown[]; cname_target: string }>("GET", `/sites/${enc(site)}`),
      create: (projectId: string, name: string) => call<{ site: Site }>("POST", `/projects/${enc(projectId)}/sites`, { name }).then((r) => r.site),
      update: (site: string, patch: { password?: string | null; spa?: boolean; firewall?: Record<string, unknown> }) =>
        call<{ site: Site }>("PATCH", `/sites/${enc(site)}`, patch).then((r) => r.site),
      deployments: (site: string) => call<{ deployments: Deployment[] }>("GET", `/sites/${enc(site)}/deployments`).then((r) => r.deployments),
      promote: (site: string, deploymentId: string) =>
        call<{ deployment: Deployment }>("POST", `/sites/${enc(site)}/promote`, { deployment_id: deploymentId }).then((r) => r.deployment),
      addDomain: (site: string, hostname: string, withWww = true) =>
        call<{ domains: unknown[]; cname_target: string }>("POST", `/sites/${enc(site)}/domains`, { hostname, with_www: withWww }),
      analytics: (site: string, days = 7) => call<{ daily: unknown[]; pages: unknown[] }>("GET", `/sites/${enc(site)}/analytics?days=${days}`),
    },
    /**
     * Deploys files to a site: sends the file list, uploads only the files the server doesn't have yet,
     * then finalizes. Works in Node 18+ and browsers.
     */
    async deploy(
      site: string,
      files: DeployFile[],
      dopts: { target?: "production" | "preview"; branch?: string; message?: string; source?: "cli" | "upload" | "github" | "mcp" | "api"; onProgress?: (done: number, total: number) => void } = {},
    ): Promise<Deployment> {
      const list = await Promise.all(files.map(async (f) => ({ path: f.path, sha: await sha256Hex(f.bytes), size: f.bytes.length, bytes: f.bytes })));
      const start = await call<{ deployment: { id: string }; missing: string[] }>("POST", `/sites/${enc(site)}/deployments`, {
        files: list.map(({ path, sha, size }) => ({ path, sha, size })),
        target: dopts.target ?? "production",
        ...(dopts.branch ? { branch: dopts.branch } : {}),
        ...(dopts.message ? { message: dopts.message } : {}),
        source: dopts.source ?? "api",
      });
      const bySha = new Map(list.map((f) => [f.sha, f.bytes]));
      const todo = [...new Set(start.missing)];
      let done = 0;
      dopts.onProgress?.(0, todo.length);
      const worker = async () => {
        for (let sha = todo.shift(); sha; sha = todo.shift()) {
          let res: Response;
          try {
            res = await doFetch(`${base}/upload/blobs/${sha}`, { method: "PUT", headers: { authorization: `Bearer ${opts.token}` }, body: bySha.get(sha) as unknown as BodyInit });
          } catch (e) {
            throw new VybaseApiError("network_error", `Upload failed: ${(e as Error).message}`, 0);
          }
          if (!res.ok) {
            const j = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null;
            throw new VybaseApiError(j?.error?.code ?? "upload_failed", j?.error?.message ?? res.statusText, res.status);
          }
          dopts.onProgress?.(++done, start.missing.length);
        }
      };
      await Promise.all(Array.from({ length: 6 }, worker));
      return call<{ deployment: Deployment }>("POST", `/deployments/${enc(start.deployment.id)}/finalize`).then((r) => r.deployment);
    },
    logs: (projectId: string, q: { event?: string; limit?: number } = {}) => {
      const qs2 = new URLSearchParams();
      if (q.event) qs2.set("event", q.event);
      if (q.limit) qs2.set("limit", String(q.limit));
      return call<{ events: { id: string; event: string; user_id: string | null; detail: Record<string, unknown>; ip: string | null; created_at: string }[] }>(
        "GET",
        `/projects/${enc(projectId)}/logs?${qs2}`,
      ).then((r) => r.events);
    },
  };
}

export type ManagementClient = ReturnType<typeof createManagementClient>;

/** .env lines for a framework, using its public-variable prefix. */
export function envLines(framework: string, url: string, publishableKey: string): string {
  const prefix =
    { vite: "VITE_", react: "VITE_", next: "NEXT_PUBLIC_", nuxt: "NUXT_PUBLIC_", expo: "EXPO_PUBLIC_", astro: "PUBLIC_", sveltekit: "PUBLIC_" }[framework] ?? "";
  return `${prefix}VYBASE_URL=${url}\n${prefix}VYBASE_PUBLISHABLE_KEY=${publishableKey}\n`;
}
