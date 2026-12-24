<p align="center">
  <a href="https://vybase.in/"><img src="https://raw.githubusercontent.com/vybase/.github/main/vybase-icon.png" width="80" height="80" alt="Vybase"></a>
</p>
<p align="center">
  <a href="https://vybase.in/">Website</a> · <a href="https://docs.vybase.in/">Documentation</a> · <a href="https://console.vybase.in/">Console</a> · <a href="https://status.vybase.in/">Status</a>
</p>

# Vybase CLI

Vybase command line: deploy sites, manage projects, functions and backend config (`vybase.config.json`), and connect Claude/Cursor with `npx vybase mcp`.

```bash
npm install -D https://docs.vybase.in/downloads/vybase-cli.tgz
npx vybase login            # paste a token from dashboard → Access tokens
npx vybase init             # pick or create a project, write its keys to .env / .env.local
npx vybase projects list
npx vybase keys <project-id>
npx vybase settings set <project-id> site_url=https://myapp.com google_enabled=true
npx vybase users list <project-id> --search gmail.com
npx vybase logs <project-id> --event sign_in_failed
```

## Deploy a site

Build first, then upload the output folder (`dist/`, `build/`, `out/`, `build/web`, … is found automatically):

```bash
npm run build
npx vybase deploy --site my-startup
npx vybase deploy --preview --branch redesign
npx vybase deployments my-startup
npx vybase rollback my-startup dpl_ab12cd34
npx vybase domains add my-startup example.com
```

## Local development

`npx vybase dev` runs Vybase on this computer (sign-in, database, SQL, storage, functions). It applies `vybase.config.json`, deploys `vybase/functions`, runs `vybase/migrations`, loads `vybase/seed.json` / `seed.sql`, and redeploys on save. Data lives in `.vybase/dev/`.

```bash
npx vybase dev
npx vybase dev --write .env.local --framework vite
```

## Functions

Server code lives in `vybase/functions/<name>/index.ts`. `fn` is an alias for `functions`.

```bash
npx vybase functions new hello
npx vybase functions serve              # http://localhost:8788/hello
npx vybase functions deploy --project prj_…
npx vybase functions list
npx vybase functions logs hello --follow
npx vybase functions invoke hello --data '{"name":"Asha"}'
npx vybase functions secrets set OPENAI_API_KEY=sk-…
npx vybase functions versions hello
npx vybase functions rollback hello <deployment-id>
```

## Backend as code

```bash
npx vybase config pull --project prj_…
npx vybase config plan
npx vybase config push --yes
npx vybase types --out vybase.d.ts
npx vybase check
```

## SQL, branches, import and export

```bash
npx vybase db enable --project prj_…
npx vybase db new create_todos
npx vybase db migrate
npx vybase db testdata orders --count 50
npx vybase branch create dev
npx vybase branch merge dev --yes
npx vybase export prj_… --out backup.zip
npx vybase import firebase --project prj_… --users users.json --hash-config hash.json --data ./export
```

## MCP for Claude and Cursor

`npx vybase mcp` speaks MCP over stdio and uses the saved token (`vybase login`) or `VYBASE_ACCESS_TOKEN`:

```json
{
  "mcpServers": {
    "vybase": {
      "command": "npx",
      "args": ["-y", "vybase", "mcp"]
    }
  }
}
```

Hosted MCP (OAuth) is also available at `https://api.vybase.in/mcp`.

Add `--json` to any command for machine-readable output (handy for AI agents and scripts).
The token is stored in `~/.config/vybase/config.json` with `600` permissions, or read from
`VYBASE_ACCESS_TOKEN`. `VYBASE_API_URL` points the CLI at another server.

Run `npx vybase --help` for the full command list.

[Download checksums](https://docs.vybase.in/downloads/SHA256SUMS) · [Documentation](https://docs.vybase.in/) · [Hosting](https://docs.vybase.in/hosting/) · [Functions](https://docs.vybase.in/functions/) · [AI reference](https://vybase.in/llms.txt) · [MIT license](LICENSE)
