/** Node-only helpers for deploying a folder (used by the CLI and the MCP server). */
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { DeployFile } from "./index.js";

const SKIP_DIRS = new Set(["node_modules", ".git", ".svn", ".hg", ".vybase", ".next", ".turbo", ".cache", ".vercel", ".netlify"]);

/** Which folder holds the built site: an explicit one, else the usual build outputs, else the folder itself. */
export function findOutputDir(cwd: string, explicit?: string): { dir: string; guessed: boolean } {
  if (explicit) return { dir: path.resolve(cwd, explicit), guessed: false };
  for (const d of ["dist", "build", "out", "public", "_site", "www", "build/web"]) {
    if (existsSync(path.join(cwd, d, "index.html"))) return { dir: path.join(cwd, d), guessed: true };
  }
  return { dir: cwd, guessed: true };
}

/** Every file under `dir` except dependencies, VCS folders, hidden files and .env files (secrets). */
export async function collectSiteFiles(dir: string, limits = { maxFiles: 20_000 }): Promise<DeployFile[]> {
  const out: DeployFile[] = [];
  async function walk(abs: string, rel: string) {
    for (const e of await readdir(abs, { withFileTypes: true })) {
      const name = e.name;
      if (name.startsWith(".env")) continue;
      if (name.startsWith(".") && name !== ".well-known") continue;
      const a = path.join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(name)) await walk(a, r);
      } else if (e.isFile() || (e.isSymbolicLink() && (await stat(a)).isFile())) {
        out.push({ path: r, bytes: new Uint8Array(await readFile(a)) });
        if (out.length > limits.maxFiles) throw new Error(`More than ${limits.maxFiles} files — is this the right folder?`);
      }
    }
  }
  await walk(dir, "");
  return out;
}
