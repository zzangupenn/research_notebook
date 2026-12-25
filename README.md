# Research Notebook

A self-hosted Markdown notebook with collaborative editing, project journals, linked experiment navigation, signed reviews, version history, a calendar, tasks and an agent API.

This repository contains application source, tests, generic deployment templates and [agent instructions](AGENTS.md). It contains no existing notebook or deployment credentials. First startup creates local state, a starter project and the built-in welcome page. The conference and quotation lists start empty.

## Run locally

Use Node.js 24, pnpm 11 and Python 3. Chromium and Poppler provide PDF support. Browser tests use Google Chrome or the browser selected by `CHROME_PATH`.

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm build
pnpm start
```

Open a second private terminal in the same checkout and run `./notebook login`. Open the generated local URL in your browser. It grants owner access. Keep it private. Use `./notebook doctor` to check the CLI connection.

The default listener is loopback on port 4177. Keep it private. The app trusts identity headers from a trusted proxy. Any external deployment must authenticate callers, strip incoming identity headers and set its own verified headers. Configure allowed origins and access rules privately. Never expose the listener directly to the internet.

## Optional integrations

- The CLI and the MCP bridge default to loopback. For remote use, supply `NOTEBOOK_URL` and a restricted credential through `NOTEBOOK_TOKEN_FILE`. See [the agent guide](AGENTS.md) and [review workflow](app/server/review-protocol.md).
- Data lives in `content/`, `config/` and `.state/`. Protect these directories and back them up separately. A source checkout cannot restore user data. Use `NOTEBOOK_ROOT` to isolate data. For multiple hosts set `NOTEBOOK_PRIMARY_ROOT` to the primary installation directory when copying journal paths.
- Replication, cloud routing, usage reporting, resource probes and archive collectors require private configuration. The resource inventory, service units, SSH aliases and cache volume identifiers are examples. Configure them locally before enabling these services. Set `VITE_ARCHIVE_URL` before building a secondary client if it needs a link to the primary archive page.
- The Docker setup binds to loopback. Create the three data directories with write access for the container's node user before starting it. Keep local environment files outside version control.

## Check the source

```sh
node --test tests/*.test.mjs
python3 -m unittest discover -s tests -p 'test_*.py'
pnpm build
```

Tests create isolated fixtures. Do not supply production credentials or a production data directory for testing.
