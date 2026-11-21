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
    keys: (projectId: string) => call<{ keys: ApiKey[]; url: string }>("GET", `/projects/${enc(projectId)}/keys`),
    settings: {
      get: (projectId: string) => call<{ settings: AuthSettings; callback_url: string }>("GET", `/projects/${enc(projectId)}/auth/settings`),
      update: (projectId: string, patch: AuthSettings) =>
        call<{ settings: AuthSettings }>("PATCH", `/projects/${enc(projectId)}/auth/settings`, patch).then((r) => r.settings),
    },
    users: {
      list: (projectId: string, q: { q?: string; page?: number; perPage?: number } = {}) => {
        const qs = new URLSearchParams();
        if (q.q) qs.set("q", q.q);
        if (q.page) qs.set("page", String(q.page));
        if (q.perPage) qs.set("per_page", String(q.perPage));
        return call<{ users: ProjectUser[]; total: number; page: number; per_page: number }>("GET", `/projects/${enc(projectId)}/users?${qs}`);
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
      const qs = new URLSearchParams();
      if (q.event) qs.set("event", q.event);
      if (q.limit) qs.set("limit", String(q.limit));
      return call<{ events: { id: string; event: string; user_id: string | null; detail: Record<string, unknown>; ip: string | null; created_at: string }[] }>(
        "GET",
        `/projects/${enc(projectId)}/logs?${qs}`,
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
