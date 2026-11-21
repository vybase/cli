<p align="center"><img src="https://raw.githubusercontent.com/vybase/cli/main/.github/banner.png" alt="Vybase" width="100%"></p>

# vybase (CLI)

```bash
npx vybase login            # paste a token from dashboard → Access tokens
npx vybase init             # pick or create a project, write its keys to .env / .env.local
npx vybase projects list
npx vybase keys <project-id>
npx vybase settings set <project-id> site_url=https://myapp.com google_enabled=true
npx vybase users list <project-id> --search gmail.com
npx vybase logs <project-id> --event sign_in_failed
```

Add `--json` to any command for machine-readable output (handy for AI agents and scripts).
The token is stored in `~/.config/zyvraon/config.json` with `600` permissions, or read from
`VYBASE_ACCESS_TOKEN`. `VYBASE_API_URL` points the CLI at another server.

---

**Vybase** is the backend for apps built with AI: auth, hosting, database and email in one platform.
Console: https://console.zyvraone.site · Docs for AI tools: https://auth.zyvraone.site/llms.txt · Built in India by [Zyvraon](https://api.zyvraone.site).

License: MIT
