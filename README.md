<p align="center">
  <a href="https://vybase.in/"><img src="https://raw.githubusercontent.com/vybase/.github/main/vybase-icon.png" width="80" height="80" alt="Vybase"></a>
</p>
<p align="center">
  <a href="https://vybase.in/">Website</a> · <a href="https://docs.vybase.in/">Documentation</a> · <a href="https://console.vybase.in/">Console</a> · <a href="https://status.vybase.in/">Status</a>
</p>

# Vybase CLI

Create projects, configure local environment variables and deploy a site from the terminal.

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

Add `--json` to any command for machine-readable output (handy for AI agents and scripts).
The token is stored in `~/.config/vybase/config.json` with `600` permissions, or read from
`VYBASE_ACCESS_TOKEN`. `VYBASE_API_URL` points the CLI at another server.

[Download checksums](https://docs.vybase.in/downloads/SHA256SUMS) · [Documentation](https://docs.vybase.in/) · [AI reference](https://vybase.in/llms.txt) · [MIT license](LICENSE)
