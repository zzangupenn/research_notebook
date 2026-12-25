# Research Notebook

A self-hosted Markdown workspace for research notes, experiments and reviews. Write together, follow links between runs, and let agents update reports through the [notebook API](AGENTS.md).

[Try the demo](#try-the-demo) · [Around the notebook](#around-the-notebook) · [Run locally](#run-locally)

## Overview

The screenshots and animations below show the notebook with fictional projects and simulated data.

![Overview with tasks, daily activity, project totals and recent writing](docs/showcase/overview.png)

*Figure 1. Start with deadlines, activity and recent writing across projects.*

## Resources

![Resource dashboard with simulated CPU, memory, disk and GPU utilization](docs/showcase/resources.png)

*Figure 2. Compare available GPUs and resource use across simulated machines.*

## File Archive

![Archive dashboard showing upload activity, storage space and project backup coverage](docs/showcase/archive.png)

*Figure 3. Track uploads, available storage and verified backup coverage by project.*

## Experiment Journal

![Journal rows with launch times, progress, comments, ratings and links to reports](docs/showcase/journal.png)

*Figure 4. The journal keeps running and completed experiments together. The starred observation contains 440 measurements.*

## Experiment Navigator

![A 3D map of eight experiment clusters rotating and zooming into one run and its connections](docs/showcase/orbit.gif)

*Figure 5. The Deep Space survey connects 264 experiments through 1,208 references. Each star opens a journal report.* [Full map](docs/showcase/navigator.png) · [Selected experiment](docs/showcase/detail.png)

Open **Deep Space → Navigator**. Drag to pan, right-drag or Ctrl-drag to rotate, and scroll to zoom. Search for `Space_J264` to see its connections, or find it in the **Experiment Journal**.

## Try the demo

Use Node.js 24, pnpm 11 and Python 3. From a fresh checkout, run

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm demo
```

Open the private local link printed in your terminal. The demo creates a temporary notebook on your computer. **Ctrl+C stops the server and deletes the demo, including your edits.** For a persistent notebook, see [Run locally](#run-locally).

The demo includes five sample projects, simulated monitoring data and a scripted two-round review. It needs no agent accounts, compute servers or cloud credentials.

## Around the notebook

In the **Deep Space** project, a simulated star dims by 1%. Follow the observation from the journal report to the editor and the review.

<details>
<summary>Open the report and see the simulated transit</summary>

![An archived experiment report showing a light curve with a flat one percent dip](docs/showcase/report.png)

*Figure 6. The model follows the brightness of the simulated star as the planet crosses its disc.* [Watch the transit](demo/media/transit.mp4) · [Full-size plot](demo/media/transit.png)

</details>

<details>
<summary>Markdown editor and live preview</summary>

In **Deep Space**, open **Measuring a planet from a dip in starlight** and choose **Split**. Edit the Markdown alongside the rendered plot, equation and table. Click the preview to jump to the corresponding source.

![Split editor with Markdown on the left and a rendered transit curve and radius equation on the right](docs/showcase/editor.png)

*Figure 7. For a uniformly bright star, a planet blocking 1% of its light has one tenth of its radius.*

</details>

<details>
<summary>Signed review and highlighted changes</summary>

Open **Review → View shared version → Preview**. The reviewer asks whether the star has uniform brightness and whether a single transit gives the orbital period. The proposer states the assumption and suggests a second observation.

![Opening a completed review and switching to the rendered comparison of the proposed changes](docs/showcase/review.gif)

*Figure 8. The two simulated participants use the notebook’s signing process. The main entry stays unchanged until the owner applies the shared draft.* [Signed conclusions](docs/showcase/review.png) · [Highlighted changes](docs/showcase/revision.png)

</details>

<details>
<summary>Projects and calendar</summary>

![Deep Space project with a pinned experiment and notes filtered by type and publication status](docs/showcase/project.png)

*Figure 9. Each project groups brainstorms, experiments, papers and thoughts alongside its journal.*

![Monthly activity heat maps and fictional conference deadlines](docs/showcase/calendar.png)

*Figure 10. Select a date to see entries, experiments and tasks for that day.*

</details>

The demo includes a [data generator](demo/seed.mjs) and ready-to-use [media](demo/media/). To regenerate the plot and silent clip, run `python3 demo/figures.py` with NumPy, Matplotlib and FFmpeg installed.

## Run locally

A normal start creates local state, a starter project and a welcome page. The sample projects are available only in the demo. The repository includes source, tests, generic deployment templates and [agent instructions](AGENTS.md). It contains no personal notebook or deployment credentials. The conference and quotation lists start empty.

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
