# 🖥️ CLI Reference

`aivin` is built on [Commander](https://github.com/tj/commander.js), so help is always available
without needing this doc:

```bash
aivin --help            # or: aivin help
aivin <command> --help  # or: aivin help <command>
```

Every command below is real - this is the exact output of `aivin --help` as of this CLI version.

```
Usage: aivin [options] [command]

aivin CLI - scaffold, run, and deploy Aivin plugins

Options:
  -V, --version                           output the version number
  -h, --help                              display help for command

Commands:
  create [options] [name]                 Create new plugin
  init [options] [name]                   Set up a new plugin step by step: asks what it should do, then generates real working code from that description
  validate [options]                      Validate manifest.json in the current directory (or --json/--stdin for scripted use)
  start [options]                         Start plugin server
  deploy                                  Deploy plugin to your org on the Aivin server
  test [options]                          Deploy to a non-production test instance, then smoke-test it with generated input and save a report to .test/
  plugin                                  AI-assisted plugin authoring
  connector                               Register and discover reusable connectors (OAuth apps / credential-form namespaces)
  pluginstore                             Self-hosted aivin-service worker (Docker) - attach it to your org as a plugin store
  mcp [options] [url]                     MCP proxy plugins - wrap an external MCP server tool/resource/prompt, no code required
  login [options] [baseUrl]               Log in and save an API key for plugin deployment (opens your browser by default)
  whoami                                  Show which account is currently logged in on this machine (reads ~/.aivin/credentials - no server call)
  key                                     Manage named API keys for your account
  browser [options] [mission]             Run an AI Browser mission - by default opens/reuses a local browser window dedicated to AI Browser (own profile, own cookies - log in once, watch missions run live from then on); --remote uses a server-side browser instead
  do [options] [agentNickname] [mission]  Have <agentNickname> work toward a goal in the background - not a specific deployed plugin
  task [options] [description]            Create a new task from a plain-language description
  workspace [options]                     Browse your workspaces and projects, and pick one to use with --workspace/--project
  agent                                   Search, install, create, and publish AI Staff agents
  project                                 Create, update, and delete projects within a workspace
  help [command]                          display help for command
```

## `aivin init [name]`

The simplest way to start: asks what the plugin should do, then scaffolds the project **and**
generates real working code from that description in one step - no separate `aivin create` +
`aivin plugin make` needed.

```bash
aivin init my-plugin
# ? Plugin name: my-plugin
# ? What should this plugin do? (be specific - this is what generates your code)
#   > Summarize a support ticket and tag its urgency low/medium/high
```

Options:

```
Options:
  --name <name>          Plugin name (if not specified, will prompt)
  --model <model>        LLM model to use for generation
  --provider <provider>  LLM provider to use for generation
```

Writes two source files instead of one, unlike `aivin create`:

- **`src/service.ts`** - the actual business logic, AI-generated from your description. A single
  exported `execute(input, ctx)` that returns plain result data (or throws a plain `Error`) - no
  `PluginResponse`/`PluginStatus` boilerplate to think about.
- **`src/main.ts`** - a thin, static wrapper (not AI-generated, doesn't change between runs). Calls
  `execute()` and packages the result into the `PluginResponse` the platform expects. This filename
  is fixed - the runtime always loads exactly `src/main.ts`, so it's never regenerated or renamed.

If code generation fails (network issue, `API_KEY` not set, etc.), `aivin init` still leaves you
with a working, deployable scaffold - it falls back to the same plain placeholder `aivin create`
writes, so nothing is left half-broken.

Regenerating later: `aivin plugin make "<new description>"` detects `src/service.ts` and targets it
instead of `src/main.ts`, so the split is preserved (see below).

Prefer no AI step at all? `aivin create` scaffolds the same project structure minus the generation -
one `src/main.ts` you write by hand.

## `aivin create`

Scaffold a new plugin project (`manifest.json`, `src/main.ts`, `package.json`, `tsconfig.json`,
`.env`, `.gitignore`).

```
Usage: aivin create [options] [name]

Options:
  --json <config>  JSON config (AI mode)
  --stdin          Read from stdin
  --name <name>    Plugin name (if not specified, will prompt)
  --silent         Silent mode
  --json-output    JSON output
```

- `aivin create <name>` (or `--name <name>`) → creates a new `<name>/` subdirectory and scaffolds
  into it, no name prompt (description still prompted).
- No name at all → interactive prompts for both name and description, scaffolding into the
  **current** directory - `mkdir`/`cd` into your target folder yourself first.
- `--json '<config>'` / `--stdin` → non-interactive/scripted mode for AI tooling, also creates a
  `<config.name>/` subdirectory. `config` needs at least `name` and `description`; anything else
  (`input`, `output`, `trigger_type`, ...) is merged straight into the generated `manifest.json`.
  `config` may also be a path to a JSON file.
- `--json-output` → prints a machine-readable `{ success, pluginDir, name, description, timestamp }`
  result instead of the usual colored console output.

```bash
aivin create my-plugin
aivin create --json '{"name":"my-plugin","description":"Summarize tickets"}'
```

## `aivin validate`

Validates a plugin config against the same rules `aivin create` enforces (name format, required
`description`, and - if present - `proxy_config` completeness for MCP proxy plugins). Doesn't touch
the network.

With no flags, validates `manifest.json` in the current directory - the common case:

```bash
cd my-plugin
aivin validate
```

```
Options:
  --json <config>  JSON config, instead of reading manifest.json from the current directory
  --stdin          Read JSON config from stdin, instead of reading manifest.json
  --json-output    JSON output
```

`--json`/`--stdin` remain for scripted/CI use where the config isn't a file on disk yet:

```bash
aivin validate --json '{"name":"my-plugin","description":"x"}'
```

## `aivin start`

Runs the current plugin directory (must contain `manifest.json` and `src/main.ts`) against a real
local server - specifically, this project's own installed `@aivin-labs/sdk`'s `bin/server.mjs`
(resolved from *this project's* `node_modules`, not the CLI's own install location - if you see
"Could not find @aivin-labs/sdk installed", run `npm install` first). Starts:

1. A real gRPC server (bind `0.0.0.0:50051`) - the same protocol the production host uses to
   trigger your handler(s). You don't call this directly.
2. In development (anything but `NODE_ENV=production`), an HTTP test shim on `:4001` (override with
   `LOCAL_TEST_PORT`) for manual `curl` testing.

```bash
aivin start
curl -X POST http://localhost:4001/invoke -H 'content-type: application/json' \
  -d '{"input":{"text":"hello"}}'
```

With more than one `plugins: []` entry, pass `mission` to pick which entry's `func` runs - it's
matched against each entry's `id`, falling back to `func` (a single-entry manifest, the scaffold
default, always resolves to its one entry - no `mission` needed):

```bash
curl -X POST http://localhost:4001/invoke -H 'content-type: application/json' \
  -d '{"mission":"summarize-ticket","input":{"text":"hello"}}'
```

SDK calls made while running default to the **production** backend (`api.aivin.cloud`) if
`SDK_ENDPOINT` isn't set in `.env` - point it at a local/dev backend instead if you don't want
that (see [Environment variables](#environment-variables) below).

### Hot-reload

Saving `src/**` or `manifest.json` re-imports the plugin in place - no more Ctrl+C + `aivin start`
again after every edit. Both the real gRPC server and the `:4001` HTTP test shim pick up the change
together. A broken save (syntax error, missing export) is reported and the *previous* working
version keeps serving until you fix it - a typo mid-edit doesn't kill the running server.

```
♻️  Reloaded (src/main.ts): my-plugin (My Plugin) v0.1.0
```

On by default in development; disabled automatically inside a real deployed container (detected via
`SDK_SECRET_FILE`, which only a real deploy sets - `NODE_ENV=production` alone doesn't reliably mean
"deployed", the platform's own container build never sets it). This same file is also the
container's entrypoint in production, where the plugin source is also bind-mounted read-only, so
there'd be nothing for the watcher to see even without this check. Turn it off by hand with
`--no-watch` or `AIVIN_START_WATCH=false`.

### Live per-call debugging: `--debug` / `--debug-json`

By default you only see a trace summary once the whole invocation finishes (`AIVIN_TRACE`, on by
default - see [Environment variables](#environment-variables)). To watch each `sdk.*` call as it
happens instead:

```bash
aivin start --debug        # human-readable: one line per call, live
aivin start --debug-json   # same events, one JSON object per line - for a script/coding agent
                            # to parse instead of pattern-matching free text
```

Both are `SDK_DEBUG=true`/`SDK_DEBUG=json` under the hood (settable directly if you're not going
through `aivin start`, e.g. inside `aivin test`'s smoke-test run). Each line/event covers exactly
one `sdk.*` call: `namespace`, `duration_ms`, `attempts`, `success`, `error` (if any).

## `aivin deploy`

Deploys the plugin in the current directory (`manifest.json` + every project file except
`node_modules/`, `.git/`, `.tmp/`, `dist/`, `build/`, `.test/`, `.gitignore`, `yarn.lock`, and
`.env`) to `POST /plugins/deploy`. Always private to your org - there's no CLI-reachable "submit to
the public store" path for regular code/Docker plugins today (that only exists through the browser
CodeEditor's publish flow, a different runtime). **MCP proxy plugins are the one exception** -
`aivin mcp <url> --publish` (below) can submit those to the community store directly from the CLI.

- `manifest.json` is normally the default `{ ...commonFields, plugins: [...] }` shape (see
  [MANIFEST.md#default-shape](https://github.com/aivin-labs/AIVIN-SDK/blob/main/docs/MANIFEST.md#default-shape)) - common fields are copied onto each
  entry in `plugins` before upload, and all entries deploy together, sharing one running
  container. The legacy flat single-object shape is still accepted.
- If every entry's `manifest.proxy_config` is set (MCP proxy plugins - see `aivin mcp create`
  below), no files are read or sent at all - just the manifest.
- `package-lock.json` is auto-generated (`npm install --package-lock-only`) before upload if missing
  - the backend's build runs `npm ci`, which requires one.
- On success, auto-increments `manifest.json`'s patch version(s) and writes back the plugin id(s)
  the server assigned.

```bash
aivin deploy
```

## `aivin test`

Same payload/logic as `aivin deploy`, but against `POST /plugins/test/deploy` - a non-production
instance for verifying the plugin runs end-to-end on real infra (real container, real gRPC, real
the SDK) before anyone else can see it. This endpoint is blocked by the backend in production.

After a successful deploy, it also **smoke-tests** every non-proxy plugin entry: generates sample
input from `manifest.json`'s `input` schema (`POST /code/generate-sample-data`), invokes the plugin
for real (`POST /plugins/execute`) against a workspace, and writes a pass/fail report to
`.test/<timestamp>.json` in the project directory (also excluded from future deploy uploads).

**MCP proxy entries are skipped by default** - there's no generic "sample input" that makes sense
for a tool schema an external MCP server defines itself, so `aivin test` deploys them but runs no
automated invoke/report unless you opt in with `--verify-proxy`. Use
`aivin plugin trigger --id <pluginId> -a "<prompt>"` (or the interactive "Test now?" step
`aivin mcp <url>` offers right after deploy) to test one by hand instead.

```
Options:
  --workspace <id>  Workspace id to run the smoke test against (default: auto-picks your first one)
  --no-smoke-test   Only deploy - skip the generated-input invoke test and report
  --verify-proxy    Also invoke MCP proxy entries for real (empty input) instead of skipping
                    them - only use if you know the underlying tool(s) have no meaningful side
                    effects
```

```bash
aivin test                        # deploy + smoke-test + report
aivin test --workspace <id>        # smoke-test against a specific workspace
aivin test --no-smoke-test         # deploy only, same as before this flag existed
aivin test --verify-proxy          # also invoke proxy entries with empty input, for real
```

`--verify-proxy` sends `arguments: {}` (not AI-generated - proxy's `input` schema is the generic
`{ data: object }` passthrough, so there's nothing meaningful to infer a "realistic" sample from)
straight to `/plugins/execute`. This really calls the external MCP server - only use it if the
tool(s) involved are safe to invoke automatically (idempotent/read-only), since a repeated `aivin
test` run means a repeated real call every time.

Entries the MCP server itself flagged destructive/non-readonly (via the MCP spec's own
`readOnlyHint`/`destructiveHint` tool annotations, surfaced on the manifest as `request_hil: true`)
are skipped even under `--verify-proxy` - that flag means "the caller vetted these tools as safe to
call automatically," which doesn't extend to a tool the server itself is warning isn't. Verify
those by hand instead (`aivin plugin trigger --id <id> -a "..."`).

## `aivin plugin make <description>`

AI-generates a plugin from a natural-language description, via `POST /code/generate-project` -
**complexity-adaptive**: the backend classifies the requirement first, and only escalates beyond a
single `src/main.ts` when it's genuinely complex.

```
Options:
  --model <model>        LLM model to use for generation
  --provider <provider>  LLM provider to use for generation
```

```bash
aivin plugin make "Summarize a support ticket and tag its urgency"
```

- **Simple/moderate** requirement (the common case): exactly one `src/main.ts`, one generation call
  - unchanged from before. Same conventions as always (`main(mission, input, ctx)`,
  `import { ai } from '@aivin-labs/sdk'`, `PluginResponse`).
- **Complex** requirement (several genuinely independent capabilities, or logic too large for one
  flat function): the backend plans a small multi-file project first, generates each file, and - if
  the plan calls for it - returns a [multi-function manifest](https://github.com/aivin-labs/AIVIN-SDK/blob/main/docs/MANIFEST.md#multi-function-plugins)
  fragment that replaces `manifest.json`'s `plugins[]` with one entry per capability.

Requires `manifest.json` to already exist (`aivin create` first).

### Self-correction loop

Generation isn't one-shot, and for a multi-file plan it isn't one-file-at-a-time either: files with
no dependency on each other generate in parallel (only a file that genuinely needs to see another
one's content, per the plan's own `depends_on`, waits for it first). After writing every returned
file, if the project's own `typescript` devDependency is installed (`npm install` already run), the
whole project is type-checked with `tsc --noEmit`. Real compiler errors (exact
`file(line,col): error TSxxxx: ...` lines) are attributed back to whichever file they were reported
against and sent to the AI for a surgical fix - up to 2 rounds, across as many files as had errors:

```
🤖 Generating plugin
✅ 2 file(s) generated (src/main.ts, src/lib/search.ts)
⚠️  2 compiler error(s) across 1 file(s) - asking the AI to fix...
✅ Fixed - clean type-check after 1 attempt(s)
```

If `node_modules` isn't installed yet, type-checking (and the self-correction it enables) is skipped
silently - run `npm install` first if you want it. If errors remain after both rounds, every file is
still written, with every remaining error printed for you to fix by hand.

Review generated code before relying on it either way - self-correction only catches what `tsc`
catches (type errors), not wrong business logic.

## `aivin plugin convert [hint]`

Hands the existing project in the current directory to the backend's agentic project-conversion
pipeline instead of generating locally. Unlike `plugin make`/`plugin init` (a single AI call per
file, run entirely from what you pass it), this command:

1. Uploads only the **directory tree** - paths and byte sizes, never file content - so the request
   stays cheap no matter how large the project is.
2. The backend scans it: it decides which files are actually worth reading (entry points,
   `package.json`, anything name-suggestive of routes/tools/skills) and asks the CLI to read them
   back one at a time, over the same socket connection `aivin plugin logs` uses.
3. It plans a conversion - single `main()` vs. a [multi-function manifest](https://github.com/aivin-labs/AIVIN-SDK/blob/main/docs/MANIFEST.md#multi-function-plugins)
   (one `plugins[]` entry per independent capability), and which files to create vs. adapt in
   place - detecting the project's shape (a plain script, an MCP server, an API backend with
   routes, a Claude-style skill) from what it actually read, not a fixed regex. If the project isn't
   TypeScript/JavaScript (Python, Go, ...), every file becomes a **port** (translated, not edited) -
   the plan always uses `create` in that case, never `update`, since there's no existing `.ts` file
   to adapt in place.
4. It generates/updates each planned file, then **verifies with a real `tsc --noEmit` run** on your
   machine (via the same tool-call channel) and self-corrects on real compiler errors, up to twice.

Every step prints live as it happens - this loop can take a while on a real project, so it's never
silent:

```bash
cd your-existing-project
aivin plugin convert
# 📂 Scanning project tree...
#    142 file(s) in tree (content read on demand by the server, never uploaded up front)
# 🤖 Converting - this loops (scan → plan → generate → verify), watch for progress below...
#
# [10:32:01] Scanning project tree (142 entries)...
# [10:32:03] Reading 3 file(s): package.json, src/index.ts, src/tools/search.ts
# [10:32:07] Plan ready: mcp_server, 2 file(s) - Two independent MCP tools found (search, fetch);
#            splitting into a multi-function manifest so each is separately callable.
# [10:32:15] Generating 2 file(s) in parallel: src/main.ts, src/lib/search.ts
# [10:32:22] Type-checking (attempt 1)...
# [10:32:23] Type-check clean
# [10:32:23] All required exports present
# [10:32:24] Running a smoke test with generated sample input (may make real SDK/AI calls using your credentials)...
# [10:32:31] Smoke test passed
# ✅ Conversion done (mcp_server, 2 file(s))
```

The smoke test only runs if the type-check passed first (no point executing code that doesn't even
compile) and `@aivin-labs/sdk` is already installed locally (`npm install`) - skipped, not failed,
otherwise. It spawns the real plugin runtime on your machine on off-default ports (won't collide with
a real `aivin start`) with AI-generated sample input, so a plugin whose logic calls `ai.prompt()` or
other SDK methods will make a real call using your credentials during this step.

```
Options:
  --model <model>        LLM model to use for generation
  --provider <provider>  LLM provider to use for generation
  --force                 Re-run conversion even if src/main.ts already exists (e.g. redo a
                          previous bad/stale result)
```

- No `manifest.json` needed first - if one doesn't exist, it's created from `package.json` (name,
  description) or the directory name.
- Fails if `src/main.ts` already exists, unless `--force` is given - the plain (no-flag) case is
  for a project that isn't a plugin yet; `--force` re-runs the whole scan/plan/generate/verify loop
  against a project this command already converted before (the earlier plan turned out wrong, the
  project changed since, whatever the reason) - `src/main.ts` isn't excluded from what gets scanned,
  so the new plan is free to mark it `update`, and the usual per-file overwrite confirmation still
  applies to it like any other existing file.
- `[hint]` is optional extra guidance, e.g. which function to focus on - passed straight to the
  backend's planning step.
- If the plan is multi-function, `manifest.json`'s `plugins[]` is replaced with one entry per
  planned capability (fresh local ids - `aivin deploy` still assigns the real ones).
- Requires a live connection to the Aivin server for the whole duration (it's not a local batch
  job) - the socket is what lets the backend read files on demand and stream progress back.
- Only one conversion can run at a time per project - starting a second one against the same
  project while the first is still running fails fast instead of racing both against the same
  files. If the previous run's process died without cleanly finishing, this frees up on its own
  within moments, not stuck for the full run duration.
- The whole run gives up after ~15 minutes regardless of how far it got, so a stuck step can't hold
  the connection open forever.

### Overwrite safety

Unlike `plugin make`, this command can touch files that **already exist** in your project - the
backend's plan may mark some as `update` (adapt in place) rather than `create` (new file):

- Before scanning starts, if the directory is a git repo with uncommitted changes, you're warned
  and (in an interactive terminal) asked to confirm before continuing at all.
- Before any individual existing file is actually overwritten, you're prompted per-file (with a
  quick `git status` hint - untracked vs. has uncommitted changes - when available) - declining
  skips just that file, the rest of the conversion continues.
- Non-interactive runs (CI/scripts) can't prompt, so they proceed automatically - the decision is
  still printed to the log either way, it's just not blocking.

Review the generated code before relying on it - self-correction only catches what `tsc` catches
(type errors), not wrong business logic, and the file/project-kind detection is a best effort, not
a guarantee.

## `aivin plugin search <query>`

Searches the platform's plugin ecosystem before you write new logic - the same relevance-ranked
lookup the platform's own agent uses to auto-select a plugin for a mission (`GET /plugins/search`).
Doesn't need to be run from inside a plugin project.

```bash
aivin plugin search "send a slack message"
```

Options:

```
Options:
  --workspace <id>   Restrict to plugins visible in this workspace (default: your whole org)
  --mcp <server_id>  List every tool/resource/prompt plugin generated from one MCP server, instead of a text search
  --store <store_id> Restrict to plugins hosted on one self-hosted plugin store (id from `aivin pluginstore ls`) - combines with the text query/--mcp
  --limit <n>        Max results to show
  --plain            Print a flat list instead of the interactive browser (for scripts/CI)
```

In a real terminal, results open in an interactive browser: `↑`/`↓` to move between matches,
`→`/`space`/`enter` to open a plugin's detail view (full description, version, input/output
schema), `←`/`esc`/`backspace` to go back to the list, `q` to quit. Non-TTY contexts (scripts, CI,
piped output) or `--plain` fall back to a flat printed list.

Call one from your own plugin with `import { call } from '@aivin-labs/sdk'` then
`await call('<plugin_id>', params)`.

## `aivin plugin info <id>`

Detail view for **one already-known plugin id**, without going through `plugin search`'s free-text
ranking first - useful when debugging a specific plugin you already have the id for (copied from
`plugin search --mcp <server_id>`'s listing, from the platform, etc.).

```bash
aivin plugin info modelcontextprotocol-servers-src-everything-read_file
```

Options:

```
Options:
  --workspace <id>  Restrict to plugins visible in this workspace (default: your whole org)
  --plain           Print flat instead of the interactive browser, if falling back to
                     closest-match results
```

There's no dedicated `GET /plugins/:id` on the backend, so this reuses `/plugins/search` with the
id itself as the query and picks the exact `id` match out of the ranked results. If nothing matches
exactly (typo'd id, or a plugin not visible to you), it prints "no exact match" and falls back to
the same interactive browser over the closest results instead of failing outright.

## `aivin plugin ask [mission]`

One-shot "just simulate the agent" mode: give it a plain-language mission and it does what a
running agent actually does at execution time - searches the plugin ecosystem the same
relevance-ranked way (`plugin search`'s lookup), picks the **top match**, and immediately triggers
it with that same mission auto-mapped onto the input schema (`plugin trigger -a` under the hood).
Where `plugin search` + `plugin trigger --id <id> -a "..."` is a manual two-step "pick, then run"
flow, `ask` collapses both into a single command - no copying an id between them.

```bash
aivin plugin ask "send a slack message to #eng saying the deploy is done"
```

```
🤖 Auto-selected: Slack Notify (87% match)  (slack-notify-abc123)
   runner-up(s): Slack Post Message, Discord Notify

🚀 Triggering Slack Notify...
...
```

Options:

```
Options:
  --top <n>          How many candidates to consider/print as runner-up context
                      (default 5) - only the top match is ever run
  -i, --input <json> Force specific fields (as JSON) alongside the auto-mapped
                      ones - explicit fields win
  --workspace <id>    Workspace id to search/run against (default: auto-picks
                      your first one)
  --agent <id>        Agent id to run as, if the plugin needs one for
                      HIL/confirm behavior to be accurate
  --watch-logs        Also stream the chosen plugin's own live console output inline
  --no-auth-prompt    Don't offer to connect/configure a missing connector
                      interactively - just print the needs_auth result and exit
  --save              Write this run's result to .test/trigger/<ts>.json
  --compare <file>    Diff this run against a previously --save'd file
```

If the auto-pick looks wrong, check the printed runner-up(s) and fall back to the manual flow -
`aivin plugin search "<mission>"` to browse candidates yourself, then
`aivin plugin trigger --id <chosen-id> -a "<mission>"` to run that specific one instead. `ask`
throws (no plugin executed) if the search comes back empty, rather than guessing.

## `aivin plugin trigger [mission] [input]`

Invokes an **already-deployed** plugin for real and prints the result - the same
`POST /plugins/execute` the platform's own Playground ("Thử nghiệm" tab) uses, so it exercises the
exact same code path a running agent would hit. Run it from the plugin's project directory -
`manifest.json` supplies the plugin id (`--func <name>` picks the entry for a multi-function
plugin) - or pass `--id` directly for a plugin with no local project directory (e.g. one built by
`aivin mcp <url>`, which deploys straight from a scan and never writes a `manifest.json` anywhere).

```
Options:
  -a, --auto <prompt>  Natural-language prompt - the platform auto-maps it onto
                       the input schema for you
  --id <pluginId>      Plugin id to trigger directly - skips the local
                       manifest.json lookup entirely
  --func <name>        Which function to trigger, for a multi-function plugin
                       (matches name/func/id) - ignored when --id is given
  --workspace <id>     Workspace id to run against (default: auto-picks your
                       first one)
  --agent <id>         Agent id to run as, if the plugin needs one for
                       HIL/confirm behavior to be accurate
  --watch-logs         Also stream the plugin's own live console output inline
                       (same feed as `aivin plugin logs`) - no second terminal
                       needed. Requires permission to view that plugin's logs;
                       most store plugins from other orgs just fall back to
                       the REST result only.
  --no-auth-prompt     Don't offer to connect/configure a missing connector
                       interactively - just print the needs_auth result and exit
  --save               Write this run's result to .test/trigger/<ts>.json
  --compare <file>     Diff this run against a previously --save'd file
```

```bash
# no local project directory - e.g. an MCP proxy plugin from `aivin mcp <url>`
aivin plugin trigger --id my-mcp-plugin-id -a "search for open issues about login"
```

**Direct mode** - `<mission>` (becomes `main()`'s `mission` argument) and `<input>` (a JSON string,
becomes `main()`'s `input` argument) both required:

```bash
aivin plugin trigger "summarize this" '{"text":"Aivin plugins are easy to write."}'
```

**Auto mode** (`-a`/`--auto <prompt>`) - give it free text instead of structured JSON; the backend's
own input-mapping (`mapDataToSchema`, the same mechanism the Playground's chat-style tester uses)
maps it onto `manifest.json`'s `input` schema for you:

```bash
aivin plugin trigger -a "Summarize this ticket: customer can't log in after the last update"
```

`<input>` can still be given alongside `-a` for fields you want to force rather than let the AI
infer - explicit values win over auto-mapped ones per field.

What gets printed:
- `--- Log ---` - the backend's own mapping/execution stage messages (`processing_log`), if any.
  This is **not** your plugin's own `console.log()` output from inside `main.ts` - it's everything
  the HTTP response itself carries, printed after the call completes.
- `--- Auto-mapped input ---` - what `-a`'s prompt actually got mapped to (`mapped_arguments`),
  only present in auto mode.
- `--- Result: <status> ---` - the plugin's real `status`/`message`/`error_code`/`data`.
- `--- Compare ---` (only with `--compare <file>`) - status + data diffed against the saved run.

Both the workspace lookup and the execute call have a client-side timeout (15s and 3 minutes) - a
hung backend fails with a clear error instead of `trigger` sitting there forever. Override the
execute one with `AIVIN_TRIGGER_TIMEOUT_MS` if you have a legitimately slow plugin.

### Watching your plugin's own console output inline: `--watch-logs`

By default `trigger` only shows what's above - not the plugin's own `console.log()`/`sdk.log()`
calls from inside `main.ts`. Pass `--watch-logs` to subscribe to that live, over the same channel
`aivin plugin logs` uses, right before firing the call - one terminal instead of two:

```bash
aivin plugin trigger --watch-logs "summarize this" '{"text":"..."}'
```

This is permission-scoped server-side to plugins you can see the container logs for (your own or
your org's deployments). Triggering a plugin from the public store that some other org owns will
print `(--watch-logs: no live console output - ...)` and fall back to the REST result only - there's
no way around that from the CLI, raw container stdout isn't something the platform exposes across
org boundaries.

### Missing a connector? `trigger` sets it up for you, right there

If the plugin needs a connector (OAuth account, or a plain credential form like SMTP
host/user/pass) that isn't configured yet, `/plugins/execute` comes back `needs_auth` instead of
running. In an interactive terminal, `trigger`/`ask` catch that and offer to fix it on the spot
instead of just printing the failure and making you go set it up in the web app:

- **OAuth connector** - asks "Open your browser to connect now?", then opens the same
  authorize-flow the web app's "Connect" button uses (falls back to printing the URL if it can't
  launch a browser), and polls in the background until you've finished. No timeout hunting - it
  waits up to 3 minutes, then retries the trigger automatically.
- **Credential-form connector** (SMTP, or any custom `credential_form` connector registered via
  `aivin connector register`) - prompts for each declared field right in the terminal (masked for
  `secret` fields), saves it, then retries.

Either way, you get exactly one automatic retry after setup - if it still needs auth after that
(e.g. you declined, or the OAuth flow timed out), the `needs_auth` result just prints as-is. Pass
`--no-auth-prompt` to skip all of this and always just print the result (useful for scripts/CI,
where there's no one to answer the prompt anyway - it's also skipped automatically whenever stdin/
stdout isn't a real TTY).

### Turning ad-hoc tries into a regression check: `--save` / `--compare`

```bash
aivin plugin trigger "summarize this" '{"text":"..."}' --save
# Saved: .test/trigger/2026-01-15T10-30-00-000Z.json

# ...later, after changing the plugin (or re-testing the same store plugin)...
aivin plugin trigger "summarize this" '{"text":"..."}' \
  --compare .test/trigger/2026-01-15T10-30-00-000Z.json
```

Lighter-weight than `aivin test`'s full deploy+smoke-test+report flow - useful for a quick "did this
still behave the same way" check on any plugin you can trigger, including ones you don't own.

## `aivin plugin logs [pluginId]`

Tails an **already-deployed** plugin's own container stdout/stderr live - the same real-time feed
the platform's own Playground log panel uses. `pluginId` defaults to the current directory's
`manifest.json` id (`--func <name>` picks the entry for a multi-function plugin), so plain
`aivin plugin logs` works from inside the plugin's own project directory; pass an explicit id to
watch a plugin you're not standing inside.

```
Options:
  --func <name>   Which function's id to resolve, for a multi-function plugin
                  (only used when pluginId is omitted)
```

```bash
aivin plugin logs
aivin plugin logs my-plugin-id
```

Prints each line as it's written (`console.log` → gray, `console.error` → red), with a local
timestamp. Runs until you press Ctrl+C. If the container restarts (redeploy/crash) mid-stream,
the connection ends - re-run the command to resume watching.

## `aivin plugin delete [id]`

Deletes a plugin you own - `DELETE /plugins/store/:pluginId` for a single one, or
`--group <groupId>` for every plugin created by one batch deploy at once (`DELETE
/plugins/group/:groupId`) - e.g. everything `aivin mcp <url>` generated in a single run, which
prints its `group_id` right after deploying specifically so you can pass it here later. Neither can
be undone.

```
Options:
  --group <groupId>  Delete every plugin sharing this group_id instead of a single plugin by id
  -y, --yes          Skip the confirmation prompt (for scripts/CI)
```

```bash
aivin plugin delete my-plugin-id
aivin plugin delete --group 66f2a1...              # everything from one `mcp <url>` run
aivin plugin delete --group 66f2a1... --yes         # skip the prompt, for scripts
```

Single delete asks a plain yes/no confirmation. `--group` asks you to **type the group id back** to
confirm (same pattern `aivin pluginstore rm` uses) since one typo'd id could otherwise delete many
plugins at once. Both skip the prompt entirely with `-y`/`--yes`. Deleting is scoped to plugins you
own server-side - a wrong/other org's id fails with "not found" rather than revealing whether it
exists.

## `aivin connector`

Connectors are reusable OAuth apps / credential-form namespaces, referenced from `manifest.json`'s
`connection_id` field so multiple plugins can share one set of user-connected credentials instead
of each prompting for the same login separately. Check for an existing one before registering a
new namespace:

```bash
aivin connector search "slack"
aivin connector list
```

```
Commands:
  register                  Register a new connector namespace, interactively
  search [options] [query]  Search connectors for something to reuse instead of registering a new one
  list [options]            List connectors visible to your org
  deprecate [id]            Hide a connector you own from search/list without breaking plugins already using it
  undeprecate [id]          Make a previously-deprecated connector you own discoverable again

Options for search/list:
  --limit <n>            Max results to show (search)
  --page <n>             Page number (list)
  --include-deprecated   Also show your org's deprecated connectors, hidden by default (list)
  --plain                Print a flat list instead of the interactive browser - for scripts/CI (both)
```

`aivin connector register` walks you through naming the namespace and picking the auth shape
(OAuth vs. a plain credential form) interactively - there's no non-interactive/scripted form, since
registering real OAuth app credentials isn't something to automate blindly. Once registered, put
the connector's id in your plugin's `manifest.json` as `connection_id` - see
[MANIFEST.md](https://github.com/aivin-labs/AIVIN-SDK/blob/main/docs/MANIFEST.md#fields) (sdk
repo).

`aivin connector deprecate`/`undeprecate` only affect discoverability (search/list) - they never
break a plugin that's already using the connector's `connection_id`, so it's safe to deprecate one
you've replaced without migrating existing plugins first.

## `aivin pluginstore`

Manages a **self-hosted `aivin-service` worker** (a Docker container you run yourself) attached to
your org as a *plugin store* - a piece of infrastructure your org's plugins can run against,
independent from Aivin's own hosted infra. A store can have multiple *nodes* (multiple machines
each running their own `aivin-service`, all attached to the same store) for redundancy/scale. This
is unrelated to the **Plugin Marketplace** (`aivin mcp <url> --publish` and the browser
CodeEditor's publish flow) - a plugin store is infrastructure you attach, not a place plugins get
published to.

```
Commands:
  create [options] [store_id]  Create a new plugin store + attach this machine as its first node
  attach [options] [store_id]  Attach this machine as another node of an existing plugin store
  ls                            List plugin stores visible to your org, with online/offline status per node
  enable [store_id]             Enable a store for your org (org admin only)
  disable [store_id]            Disable a store for your org without deleting it (org admin only)
  rm [options] [store_id]       Delete a store - revokes EVERY node attached to it, not just this machine (org admin only)
  detach [options]              Remove THIS machine's pairing only (local file only, no BE call)
```

```bash
aivin pluginstore create my-store --label "Production store"
aivin pluginstore ls
```

`create`/`attach` both end by writing `worker-identity.json` into a data directory (default
`~/.aivin/service-data`, override with `--data-dir`) - the machine's actually-running
`aivin-service` process watches that directory (`fs.watch`) and pairs itself automatically the
moment the file appears. Neither command needs `aivin-service` to already be running, and neither
restarts any container - the CLI's job ends at writing the file; pairing itself is the worker's own
responsibility.

```
Options (create):
  --label <label>       Display label for the store (defaults to store_id)
  --node-label <label>  Display label for this node/instance
  --data-dir <path>     Where to write worker-identity.json (default: ~/.aivin/service-data)

Options (attach):
  --node-label <label>  Display label for this node/instance
  --data-dir <path>     Where worker-identity.json is written (default: ~/.aivin/service-data)
```

`aivin pluginstore detach` is the local-only inverse of `attach`/`create`: it deletes
`worker-identity.json` from this machine (`--data-dir` to point at a non-default location) without
calling the backend at all - the running `aivin-service` notices the file is gone and un-pairs on
its own. To actually revoke a node/store server-side (so it can't reattach with an old token), use
`aivin pluginstore rm` instead - **org admin only**, and destructive: it revokes every node attached
to the store, not just this machine, hence the `-y`/`--yes` flag to skip the confirmation prompt in
scripts.

`enable`/`disable` don't delete anything - they just toggle whether your org's plugins are allowed
to route to the store right now, so you can pull a store out of rotation (e.g. for maintenance)
without losing its configuration or having to re-attach nodes afterward.

## `aivin mcp <url> [--publish|--private|--org]`

The one-shot path from "here's an [MCP](https://modelcontextprotocol.io) server" to deployed
plugin(s) - unlike `aivin mcp create` below (which scaffolds exactly 1 tool/resource/prompt you
already know the transport/command/name for), this scans a whole server and converts everything it
finds, interactively:

1. **Scan** (`POST /plugins/scan-mcp`) - `<url>` can be a GitHub/GitLab repo, an npm/Smithery
   package, or a live MCP server URL. Reads the repo/README or handshakes the live server directly.
   Only scan URLs you actually trust - this step connects to (and, for a live handshake, effectively
   runs) whatever's at that address to introspect it, same trust model as installing a dependency
   from source. Bounded to 60s (scanning a live server can legitimately take longer than the other
   steps, which is why this one gets more headroom) so an unresponsive server fails with a clear
   error instead of hanging the CLI indefinitely. The scan response also carries a deterministic
   `repo_id` (derived from the source URL, same convention the backend uses for every discovery
   path so the same server always converges on one id) - right after a successful scan, this is
   used as an exact `plugin search --mcp <repo_id>` lookup, so anything printed here really is from
   this exact server, not a fuzzy text guess. Still informational only - never blocks the flow.
2. **Select** - checkbox prompt lists every tool/resource/prompt found (all checked by default);
   space to toggle, enter to continue with only what you actually want as plugins.
3. **Build manifests** (`POST /plugins/build-mcp-manifests`, 30s timeout) - one `PluginManifest` per
   selected item, generated server-side (not typed by hand like `aivin mcp create` requires).
4. **Edit** (optional) - confirm prompt offers to rename/redescribe any of the generated plugins
   before anything is deployed. A second, separate optional prompt offers to attach one connector
   (existing or newly registered) as every generated manifest's `connection_id` in one go - see
   [`aivin mcp create`](#aivin-mcp-create-name)'s connector section above for what that buys you.
5. **Confirm** - since the checkbox in step 2 defaults to everything checked, this step asks for an
   explicit yes ("Deploy N plugin(s) to your org? This can't be undone from the CLI.", default
   **No**) before anything actually goes out. In a non-TTY context (scripts/CI) this step is skipped
   entirely - the same as everywhere else in the CLI, only a real terminal gets a confirmation prompt.
6. **Deploy** (`POST /plugins/deploy`, 60s timeout) - always org-scoped first, regardless of the
   visibility flag below (there's no narrower per-workspace scope for plugins today). Prints a
   `group_id` afterward - save it if you might want to remove everything from this run later in one
   shot with [`aivin plugin delete --group <groupId>`](#aivin-plugin-delete-id).
7. **Publish** (only with `--publish`, 30s timeout per submission) - submits each deployed plugin for
   community review (`POST /plugins/store/submit`) - the backend re-verifies each one LIVE against
   the real MCP server before it reaches the review queue, not just whatever got deployed (see the
   backend's own `marketplace-catalog.md` docs, §"Tự submit plugin MCP lên store", for the full
   gate). A submission can't be withdrawn from this CLI either once sent.

   **Blocked, not just warned**: a manifest whose `proxy_config.auth_secret_key` is set is skipped
   entirely at this step (never submitted) instead of being sent as-is. `auth_secret_key` is an
   admin-level credential meant to be shared by everyone *within the org that deployed it* -
   publishing means other orgs can call this same plugin, and there is no confirmed backend step
   that strips or reissues that credential per installing org, so submitting it unchanged would let
   another org's calls silently resolve to (and spend/exhaust/expose) your org's credential. Rebuild
   the plugin with a connector-bound environment variable instead (`aivin mcp create`'s interactive
   auth setup, "one or more environment variables" → bind to a connector) - that path resolves
   credentials per the *calling* org/user, not off the shared manifest, and is safe to publish.
8. Prints ready-to-run `aivin plugin trigger --id <id> -a "..."` / `aivin plugin logs <id>` for
   every plugin deployed, and offers to run one right now, interactively - see
   [`aivin test`](#aivin-test) above for why this exists (its automated smoke test skips proxy
   plugins entirely, so this interactive step is currently the *only* built-in way to verify a
   freshly-converted MCP plugin actually works before walking away from the terminal).

```
Options:
  --publish   Deploy to your org, then submit for community store review
              (needs admin approval)
  --private   Deploy to your org only - default
  --org       Alias of --private - there is no narrower per-workspace scope today
```

```bash
aivin mcp https://github.com/example-org/example-mcp-server
aivin mcp https://github.com/example-org/example-mcp-server --publish
```

## `aivin mcp create <name>`

Scaffolds a **manifest-only** plugin (`proxy_config.type: "mcp"`) that proxies straight to an
external [MCP](https://modelcontextprotocol.io) server's tool/resource/prompt - no `src/main.ts`,
no `package.json`, nothing to run. `aivin deploy`/`aivin test` detect this automatically.

```
Options:
  --transport <transport>      stdio | sse
  --command <command>          Command to launch the MCP server (stdio transport)
  --args <args>                Space-separated args for --command (stdio transport)
  --url <url>                  Remote MCP server URL (sse transport)
  --kind <kind>                tool | resource | prompt (default: tool)
  --tool-name <name>           MCP tool name (kind=tool)
  --resource-uri <uri>         MCP resource URI (kind=resource)
  --resource-mime-type <mime>  MIME type of the resource (kind=resource)
  --prompt-name <name>         MCP prompt name (kind=prompt)
  --description <description>  Plugin description
  --auth-secret-key <key>      Name of the workspace secret to use as the
                               token/credential, if the MCP server needs auth
  --auth-type <type>           auth_type value to send (default: "bearer" when
                               --auth-secret-key is set) - check your backend
                               for which values it supports
  --connector <id>             Existing connector id for this plugin's connection_id
                               (readiness/"needs login" display only - see below)
```

- Fully interactive → run with no flags at all: prompts for everything, in order.
- Fully flagged → fully non-interactive/scriptable, no prompts. `--transport` and `--kind` are
  inferred from whichever flags you pass (`--command` implies stdio, `--url` implies sse;
  `--tool-name`/`--resource-uri`/`--prompt-name` each imply their own `--kind`) - spell them out
  explicitly only if you're scripting this without any of those (unusual).
- **Partially flagged, real terminal** → prompts for exactly what's still missing, not everything -
  e.g. `aivin mcp create foo --transport stdio` alone still prompts for `--command` instead of
  failing with a generic validation error.
- Passing more than one kind-identifying flag at once (e.g. both `--tool-name` and
  `--resource-uri`) without an explicit `--kind` prints a warning and picks one by priority
  (tool → resource → prompt) rather than silently dropping the other with no explanation.
- Whatever's still missing once prompting is done (or immediately, outside a real terminal) fails
  fast with the exact flag(s) needed, e.g. `Missing required field(s): --command <command>,
  --tool-name <name>`.

```bash
# stdio (local command)
aivin mcp create fs-tools --command npx --args "-y @modelcontextprotocol/server-filesystem /data" \
  --tool-name read_file --description "Read files via MCP"

# sse (remote server)
aivin mcp create doc-search --url https://example.com/mcp \
  --tool-name search_docs --description "Search external docs via MCP"
```

See [MANIFEST.md#mcp-proxy-plugins](https://github.com/aivin-labs/AIVIN-SDK/blob/main/docs/MANIFEST.md#mcp-proxy-plugins) for the full `proxy_config`
field reference.

**Auth for a `mcp create` plugin, interactively**: leave `--auth-secret-key` off in a real terminal
and you're asked "Does this MCP server need auth?" with three choices:

- **No auth needed.**
- **One shared token for everyone** (typical for a remote/sse server) - the classic bearer-token
  case, sent as `proxy_config.auth_secret_key`/`auth_type`. One value, shared by the whole org.
- **One or more environment variables** (typical for a local/stdio server) - drops into a loop
  ("Variable 1 name:", Enter on blank to stop) where each declared name is either left for **every
  workspace to configure on its own** later (no OAuth - the platform's own "configure this plugin"
  screen collects the value per workspace) or bound to a **connector** (search-as-you-type over
  `aivin connector search`'s same endpoint, list your org's if the query is left blank, or register
  a brand new one right there - same flow as `aivin connector register`, no separate command
  needed) for automatic per-user/per-workspace OAuth resolution.

This maps onto `manifest.initable`/`manifest.initial[varName].connection_id` - the fields the
backend's plugin execution path (`PluginProxyService.resolveMcpEnv`) actually reads to merge
credentials at call time, in increasing priority: the shared `auth_secret_key` first, then each
workspace's own configured value, then OAuth auto-fill for any field bound to a connector. This is
genuinely three tiers merged per call, not three alternatives to choose between - declaring some
fields as connector-bound and others as "workspace configures it" on the very same plugin is normal
if the MCP server needs more than one kind of credential.

Only declarable interactively - like `aivin connector register`, there's no non-interactive/scripted
form for the env-var loop (declaring several named fields isn't something to automate blindly).

**What `--connector <id>` actually does (and doesn't)**: it sets the manifest's top-level
`connection_id` directly, without going through the loop above. That field only drives the
"requires logging in to a connector" readiness badge (see `plugin info`/`plugin search`'s detail
view) - it is **not** read by the MCP execution path at all, so it injects nothing into the running
MCP server by itself. If you use the interactive env-var loop and bind a field to a connector, the
top-level `connection_id` gets set *for* you automatically (derived from whichever connector the
declared field(s) actually use), for consistency with that badge - you shouldn't normally need
`--connector` directly unless you're deliberately setting the readiness badge independently of any
declared env var.

`aivin mcp <url>` (below) offers a simpler, single-connector version of this same idea - one prompt
to attach a connector to every generated manifest at once, right before the final deploy
confirmation, for when a whole MCP server shares one auth scheme rather than needing individual
per-tool env-var declarations.

## `aivin login`

Saves an API key **once, machine-wide**, to `~/.aivin/credentials` - not the current project's
`.env`. Logging in is a per-machine thing, not a per-project one, so you only need to run this once
regardless of how many plugin projects you work in - every project's `deploy`/`test`/`plugin make`
picks it up automatically.

```
Options:
  -k, --api-key <key>  Set API key directly (skip login entirely)
  --basic              Log in with email/password directly in the terminal instead of a browser
  --google             Alias of the default browser flow - pick Google once the page opens
  --client <client>    Client/org id to use with --basic (default: "aivin.cloud")
```

**Default (no flags) - browser flow, recommended:**

```bash
aivin login
```

Opens your default browser to the platform's actual login page (`https://app.aivin.cloud`) with
a one-time state token and a `localhost` callback URL. Log in exactly the way you normally would in the
browser - custom-domain org, password, Google, OTP, whatever applies to your account. Once you
confirm on the "Aivin CLI wants to create an API Key" prompt that appears after login, a fresh key
is minted (named after this machine's hostname, replacing any previous key with that same name) and
handed back to a tiny local HTTP server the CLI started for this one request, then saved to
`~/.aivin/credentials`. The browser tab never shows you the raw key - only the CLI does.

`--google` doesn't change anything technically; it's just documentation that once the page opens
you can pick "Log in with Google" there, same as any other login on that page.

**`--basic` - no browser, terminal-only:**

```bash
aivin login --basic
```

Prompts for email/password directly and logs in against the default/shared client only (`--client`,
falls back to `"aivin.cloud"`). If your account belongs to a custom-domain organization, this won't
resolve that domain for you - use the default browser flow instead, which handles it the same way
the web login page does.

**Already have a key:**

```bash
aivin login --api-key <key>
```

Skips login entirely - just saves the given key to `~/.aivin/credentials`.

## `aivin server`

Choose which Aivin server this machine uses. The choice is stored in `~/.aivin/server.json`; CLI API login contexts and remote-device pairing tokens remain separate for each server.

```bash
aivin server                 # show the active server
aivin server cloud           # production API (https://api.aivin.cloud)
aivin server vn               # Vietnam API (https://api.aivin.vn)
aivin server local            # localhost:3001
aivin server local:3247       # localhost on a custom port
aivin server https://host     # self-hosted server
```

`aivin server <target> --force` skips the confirmation before stopping a running remote connection. Installers use this when applying the environment selected by their download domain. Reinstalling from a different Aivin domain can require pairing the computer again on that server. Set `AIVIN_PRESERVE_SERVER=1` before reinstalling to keep the current server.

Aivin-owned `*.aivin.cloud` and `*.aivin.vn` hosts resolve to their API host, while explicit API hosts are retained. Only localhost accepts HTTP. The tray menu also has Cloud, VN, and Local choices. Switching servers with a running daemon asks before stopping its current work; the tray then reconnects using that server?s saved pairing, or asks to pair if none exists. Pairing codes are server-specific, so include `--server` when a code was created on a non-default server.
## `aivin whoami`

Shows which account is currently active on this machine - reads `~/.aivin/credentials` straight
off disk, **no server call**, so it works offline and never fails due to a network/auth problem
(if anything, it's the fastest way to check that a previous `aivin login` actually saved
something).

```bash
aivin whoami
```

```
✅ Logged in
   Email:  jane@example.com
   Name:   Jane Doe
   Org:    Acme Inc
   Server: https://api.aivin.cloud
   Logged in at: 1/15/2026, 10:30:00 AM
```

Email/name/org/login-time only exist at all if the currently-effective `API_KEY` is the exact one
`aivin login` saved (i.e. `~/.aivin/credentials`, the machine-wide default) - identity is captured
once, at login time, and cached alongside the key. If a project's own `.env` overrides `API_KEY`
with a different key, `whoami` says so explicitly instead of guessing:

```
   (API_KEY is from this project's .env, not `aivin login` - no recorded identity/login time)
```

## `aivin key`

Manages *named* API keys on your account - separate from the one machine-wide key `aivin login`
saves. Useful for giving a CI pipeline, a teammate's script, or any other caller its own key you can
revoke independently later.

```
Commands:
  gen [options] <name>     Create (or replace) a named API key for your account - shown only once
  revoke [options] <name>  Revoke a named API key for your account
  list [options]           List API keys on your account
```

```bash
aivin key gen "ci-pipeline"         # prompts for your account password, prints the new key once
aivin key gen "ci-pipeline" --save  # also saves it to ~/.aivin/credentials as this machine's default
aivin key list                      # see what's on your account
aivin key revoke "ci-pipeline"      # revoke it by name
```

All three authenticate with the `API_KEY` `aivin login` already saved - no email/password prompt for
`list`/`revoke`. `gen` is the exception: it still asks for your **account password** (not email) as
a step-up check, since minting a new key from an existing one is the one action here that could
otherwise let an already-leaked key re-provision itself indefinitely even after you revoke it.
`list`/`revoke` only read or remove access, never grant it, so they need no such check.

`aivin key gen` replaces (not accumulates) any existing key with the same name, the same way
re-running `aivin login` replaces this machine's own key.

## `aivin browser [mission]`

Runs an **AI Browser** mission - a multi-step, self-correcting agent that drives an actual browser
(not this plugin's code) to complete a goal. Two modes, picked by `--remote`:

```
Options:
  --remote                 Use a server-side pooled browser instead of your own local one (no
                            local browser needed, no cookies/logins carried over)
  --debug-port <port>      Local mode only: port to launch the AI Browser window's remote
                            debugging on (default: 9222, auto-tries a few nearby ports if that
                            one is taken by something else)
  --browser <edge|chrome|brave|chromium>
                           Local mode only: which browser to drive - default: auto-detects your
                            OS's actual default browser, falling back to whichever of
                            Edge/Chrome/Brave/Chromium is installed
  --separate-browser       Local mode only: always use the dedicated AI Browser window, never
                            your everyday browser
  --url <url>              Local mode only: open this URL before the mission starts, instead of a
                            blank page (auto-guessed for a few well-known sites mentioned by name
                            in the mission if omitted)
  --workspace <id>         Workspace id to run in (default: your personal workspace)
  --project <id>           Project id within the workspace (--remote only)
  --agent <id>             Agent id to run as (default: an auto-created/cached agent for local
                            mode, or the workspace's default agent for --remote)
  --no-watch                Fire the mission and return immediately - skip streaming live
                            progress and auto-opening the viewer
  --view                    Just (re)open the fullscreen interactive viewer for whatever HIL
                            session is already active - no mission is started
```

**Local mode (default)** - drives a browser on your own computer via its remote-debugging protocol
(CDP), through the same guarded tunnel `aivin remote` uses. Which browser, in order:

1. **Your everyday Chrome/Edge**, if you've switched on remote debugging in it yourself
   (`chrome://inspect/#remote-debugging`, or `edge://inspect/#remote-debugging`; Chrome 144+). The
   browser asks you to **Allow** the connection once. Every login you already have works. The AI
   opens its own tabs in the background, and your own tabs stay read-only to it. `--separate-browser`
   skips this step.
2. **Otherwise, a dedicated AI Browser window**, on its own profile (`~/.aivin/browser-profile`),
   not your regular one. Cookies and logins persist there across runs. The first time you use a
   site, you log in once, same as in a fresh browser. The CLI opens this window itself, and
   reuses it while it's open. A Chrome/Edge window on any other profile is never attached to, even
   if it has a debug port open.

Either way, every command the server sends is filtered. No `file://` or browser-internal pages, no
picking files from your disk, and no loading extensions. Downloads always go to `~/Downloads/Aivin`,
and executables are cancelled as soon as they start downloading.

In the AI Browser window, the tabs a mission opens (and the popups they open) are put in one
**tab group** named after the mission, with a different color per mission running at the same time.
Tab groups have no CDP command, so the CLI loads a small extension of its own into that profile
(`~/.aivin/browser-extension/tab-groups`, permissions `tabGroups` + `debugger`). The server can't
reach it. A window opened by an older CLI version doesn't have this - close it and rerun. Your
everyday browser's tabs are not grouped, because the CLI never installs anything into your own
profile.

If the AI Browser window can't be started, `aivin browser` prints the exact launch command for your
OS/browser instead of failing silently:

```bash
aivin browser "Find the top 3 posts on Hacker News right now and summarize them"
```

A live viewer window opens automatically once the mission needs human input (HIL) or, by default,
as soon as it starts - `--no-watch` skips this and just prints progress to the terminal instead.

**Remote mode (`--remote`)** - runs on a server-side pooled browser instead, no local browser
required, no cookies from your machine carried over. Useful for CI, headless environments, or
missions that don't need a logged-in session on a specific real account.

```bash
aivin browser --remote "Check the current price of BTC on coinmarketcap.com"
```

`aivin browser --view` alone (no mission) reopens the interactive viewer for whatever HIL session
is already active, without starting anything new - handy if you closed the auto-opened window by
accident.

## `aivin remote` — let your agents work on this computer (Device Agent)

Turns this computer into a device your Aivin agents can hand jobs to (`official.device_agent`): run commands, read/search/edit
files, inspect projects and the system — only inside the folder you allow.

```bash
aivin remote start --dir D:\code     # first run pairs this computer (device token), then listens for work
aivin remote do "run the tests of the be project and summarize failures"
aivin remote devices                  # your paired computers + online state
aivin remote org-computer [--json]    # your organization's Cloud Computer status (read-only, never turns it on)
aivin remote pause | resume           # local kill switch - refuses every remote call while paused
aivin remote unpair [deviceId]        # revoke (token stops working immediately)
aivin remote memory list|search|add|forget|clear   # on-device memory, plain YAML in ~/.aivin/memory/
aivin remote meeting start "Weekly sales" --then "summarize and draft an email to my manager"   # meeting notes (Windows)
aivin remote meeting stop | status | list | show [id]
aivin remote status | test | logs | reindex | enable | disable | reset-id
```

- **Device token, not your API key**: pairing (`POST /plugins/device-agent/devices/pair`) gives this machine its own token
  (`~/.aivin/device-credentials.json`, the server only keeps a hash). Revoking a device never touches your API key.
- **Cloud Computer status**: `org-computer --json` prints one JSON object on stdout — `state` (`unavailable`, `stopped`,
  `starting`, `online`, `failed`), `online` (boolean) and the other fields the server returns. Exit code 0 even when the state
  is `unavailable`; not signed in, network errors or a server without the endpoint exit non-zero with the reason on stderr.
- **Tools per device**: discovered from what is installed (git, ripgrep, node, python, docker…) — `aivin remote status` lists them.
- **Permissions come from the agent's own rules** (autonomous decisions / needs approval / must not): every step that changes
  something goes through the platform policy gate and may ask you to approve. This computer keeps a hard floor the server cannot
  change: allowed folder (checked with realpath, symlinks can't escape), secrets stripped from command environments, a safety net
  against system-destroying commands, and the kill switch.
- **Memory stays on this computer**: `~/.aivin/memory/<kind>.yaml` (edit by hand if you like) + `vectors.json`; the agent recalls it
  before planning and saves procedures that worked.
- Env: `AIVIN_REMOTE_HOME` (config folder), `AIVIN_REMOTE_LIMIT_<GROUP>` (parallel limit per tool group: fs_read, fs_write, exec, git, system, memory).
- **Stays up to date by itself**: the listener checks for a new release about every hour (and right away when the Aivin server
  asks for a newer minimum version). When started with the computer (`aivin remote enable`), it switches to the new release once the
  computer has had no remote work for 10 minutes; in a window you started yourself it only tells you to restart. If the new release
  crashes 3 times before it has run for 10 minutes, the previous release is put back and the bad one is skipped - by the auto-start
  script itself (Windows: the Aivin tray app, or the VBS script on older setups; macOS / Linux `~/.aivin/aivin-remote-run.sh`) when it crashes right at start, otherwise by aivin on the
  next start. Auto-start set up by an older aivin lacks the first part: run `aivin remote enable` again to get it. See `aivin update`.
- The Aivin server can only *suggest* versions (a minimum version, the latest published one, releases on hold) - it can never choose
  where aivin downloads from or what it installs. If the download site reports an older release than the server knows about, aivin
  warns once that the site may be blocked; a release on hold (e.g. because several computers had to roll back from it) is not
  installed by the background updater (`aivin update --to` still can).
- **Aivin mascot on screen** (Windows): while the listener runs, a small Aivin bot floats over your windows. Its speech bubble shows
  the main thing the agent is doing on this computer; drag it anywhere (the spot is remembered). Hover it to **ask Aivin**: a small
  box pops up above it (and slips away when the mouse leaves, unless you are typing, talking or waiting for an answer); click the
  bot or the box to type (Enter) - it becomes a real chat on Aivin (also listed in your chats on the web), with the progress and the
  answer shown in the box. The window you were using right before you reached for the bot (or pressed the mic hotkey) goes along
  with the question, so "what's wrong here?" or "fill this in" means that window: the agent can read it (`gui.observe`) or take a
  screenshot (`screen.capture`); it only looks when the question needs it. Or click the mic to **talk with Aivin live**, like the mic on the web: it listens all the time, answers
  out loud and both sides show up as text in the box; click the mic while it talks to interrupt, while it listens to end. Its voice
  is not picked up by the mic (your words are ignored while it talks), so interrupt with the button. Right-click it for the detailed activity log and a "Pause AI" button (the same kill switch
  as `aivin remote pause`). The activity panel also has **Turn mascot off**: the mascot fades and slides away before its window closes,
  while the listener keeps running in the background. Run `aivin ui` to bring it back immediately, or use `aivin remote mascot on` and
  restart the listener. Apart from the open ask box it never takes keyboard focus; it is left out of screenshots and screen sharing,
  and steps aside while the agent controls an app window. `aivin remote mascot off` turns it off persistently; `aivin remote start --no-mascot`
  hides it for one run. Texts follow `AIVIN_LANG` / the system language. See the dedicated [Aivin mascot guide](AIVIN_MASCOT.md)
  for interaction, state, shortcut, privacy and troubleshooting details.
- **Meeting notes** (Windows): ask the mascot something like "take notes of this meeting, then send my manager a summary". You can also
  run `aivin remote meeting start "<title>" --then "..."` yourself.
  - **What's recorded:** the computer's own sound (what the others say) and your microphone, plus a screenshot whenever the screen
    changes (shared slides). This works with any meeting app (Google Meet, Zoom, Teams, Zalo...), and nobody joins the meeting on
    your behalf.
  - **Approval:** the agent can't start a recording on its own. Starting one always needs a click on **Allow** on this computer, and
    you get a notification while it runs. Tell the other participants that they are being recorded.
  - **When it stops:** when the meeting window closes and the computer goes quiet, after 10 minutes of silence, after 3 hours, on
    `aivin remote meeting stop`, or when you press Pause.
  - **The transcript:** it is made only after the meeting is over, by sending ~30 s pieces through Aivin's voice-to-text.
    Then the audio files are deleted. If you gave an instruction ("then"), a new chat turn starts by itself with it. The
    agent reads the transcript with `meeting.transcript`, writes the summary and drafts the email. Sending still asks you on this
    computer first.
  - **Where it's stored:** `~/.aivin/meetings/<id>/`, which the file tools can't read. If you name a `save_dir` in the allowed area,
    it's stored there instead, so the files can be attached to an email.
  - **Restarts:** if the listener restarts mid-meeting, the transcript is finished on the next start, and background updates wait
    until the meeting is done. `--no-meetings` (or `AIVIN_REMOTE_MEETINGS=0`) turns it off.
  - **Speaker labels:** each line of the transcript is labelled **Me** (your microphone) or **Others** (the computer's sound). Pieces
    are cut where the talking switches between the two. The other participants are not told apart from each other.
  - **Screenshots on request:** the agent can also take a screenshot of the whole screen (`screen.capture`). The mascot is never in it.
- **Clipboard**: the agent can read what you copied (`clipboard.read`) and put text on the clipboard for you to paste
  (`clipboard.write`). On Windows it can also read images and files copied in Explorer; on macOS (`pbpaste`) and Linux (`wl-paste`,
  `xclip` or `xsel`) only text. Anything a password manager marks private when copying (KeePass, 1Password, Bitwarden…) is never
  read. Windows' own clipboard history skips the same content.
- **Controlling app windows** (Windows): when a job has no file, command or app API to go through (an accounting or ERP app, a
  settings dialog, Save As), the agent can read and use app windows like you do.
  - **How it sees:** it reads the window's accessibility tree, the same list of buttons, fields and menus that screen readers use
    (`gui.observe`, `gui.find` for big windows). When an app draws its own interface and the tree is nearly empty, it takes a
    screenshot and reads the text on it with Windows' built-in OCR, on this computer. Install the Vietnamese OCR language pack
    (Settings → Time & language → Language & region → Vietnamese) for Vietnamese text.
  - **How it acts:** clicks, fills fields, ticks boxes, picks list items, scrolls, presses shortcuts (`gui.act`), opens installed apps
    or documents in the allowed folders (`gui.open_app`), and waits for a dialog or button to appear (`gui.wait_for`). It uses the
    app's accessibility actions first, so most steps work while the window stays behind yours. Only when an app needs the real
    mouse or keyboard does it bring the window to the front. Windows it opens are sent behind yours.
  - **You stay in control:** touch the mouse or keyboard and the agent stops before its next real mouse/keyboard step and asks you.
    The first time it controls a window (then at most every 5 minutes) you get a notification. `aivin remote pause` or the mascot's
    "Pause AI" stops everything.
  - **What it never does:** type into password fields, control password managers, UAC prompts, the lock screen or Windows Security,
    or open programs and scripts by path. Unless the computer was started with `--full-access`, it also leaves terminals,
    Registry Editor, Task Manager, code editors (VS Code, Cursor, JetBrains…) and agent apps (Claude, ChatGPT…) alone, because
    typing commands there would get around the allowed folders.
  - **When it asks first:** paying, deleting for good, signing out, or pressing Send / Post when you did not ask for it to be sent.
    Other clicks don't ask, unless the agent's own rules say so.
  - Excel, Word and Outlook go through the apps directly (`office.*`), without clicking. `--no-gui` turns window control off.

## `aivin ui`

Shows the Aivin mascot with its ask box open, ready to type (Windows). If the listener (`aivin remote start`) is not running it is
started in the background - through the Aivin tray app when it is installed (`aivin desktop install`), else the older "Aivin Remote"
scheduled task, otherwise as a detached process. A computer that is not connected yet gets the pairing instructions.

Preview all eight mascot animations locally without pairing or starting the listener:

```bash
aivin ui --demo
```

Current live-interface capture of the real ask box, mascot, chat and attached-file states: [media/aivin-mascot-live.gif](media/aivin-mascot-live.gif)

## `aivin desktop`

Puts Aivin on the desktop like a regular app: an icon you can click, an entry the system search finds, and a start-with-the-computer
setting you can change in the system's own settings. The installers (`install.ps1`, `install.sh`) run `aivin desktop install` for you
(on Linux only when there is a graphical session; `AIVIN_NO_DESKTOP=1` skips it, `AIVIN_NO_AUTOSTART=1` installs without starting with
the computer).

```bash
aivin desktop install                 # app + search entry + start with the computer (on by default)
aivin desktop install --no-autostart  # same, without starting with the computer
aivin desktop install --open-platform # Windows: open the platform app window after install
aivin desktop uninstall               # closes the app (and the listener it runs), removes all of it - `aivin` itself stays
aivin desktop                         # status
```

Developing the CLI: `aivin desktop install` and `aivin remote enable` run from a source checkout (Node) keep an installed `aivin` executable
as the program the background app starts, because a listener running on Node cannot update itself. Add `--use-node` to run the background
app from the checkout on purpose; run the installer or `aivin desktop install` from the executable to go back.

On Windows, `install.ps1` asks how Aivin should start. The recommended choice (default: press Enter) creates Desktop and Start
shortcuts, starts Aivin in the background with Windows, and opens the platform app window after setup. The other choices keep
Aivin in the background without opening the platform, or open the platform once without enabling startup. Set
`AIVIN_OPEN_PLATFORM=0` or `AIVIN_NO_AUTOSTART=1` to override the prompt for scripted installs. For example:

```powershell
$env:AIVIN_OPEN_PLATFORM='0'; irm https://get.aivin.vn/install.ps1 | iex
```

| | Windows | macOS | Linux |
|---|---|---|---|
| Icon | system tray (`%LOCALAPPDATA%\Aivin\Aivin.exe`) | menu bar (`~/Applications/Aivin.app`) | system tray (needs python3 + AppIndicator) |
| Found by | Start menu | Spotlight / Launchpad | app menu (`~/.local/share/applications/aivin.desktop`) |
| Start with the computer | Task Manager → Startup apps | System Settings → General → Login Items | Startup Applications (GNOME) / Autostart (KDE) |

- **The icon** is in colour while Aivin is taking work, grey when paused, stopped or not connected. Its menu: connect this computer
  (asks for the code from Aivin), pause / resume work (the kill switch), start with the computer, quit
  (which also stops the listener). On Windows, clicking the icon opens the mascot and its ask box.
- **Keeps the listener running**: the app runs `aivin remote start --quiet` hidden. It restarts it when it crashes (after 10 s, then
  longer, up to 5 minutes), switches to a newly installed release right away (exit code 75), and puts the previous release back when a
  new one keeps crashing at start. If you run `aivin remote start` yourself in a terminal, the app leaves it alone and takes over again
  once you close that window. Opening Aivin from the search again while it runs just opens it.
- **Start with the computer** is one setting, whichever way you change it: the app's menu, `aivin remote enable` / `disable`, or the
  system settings in the table. `aivin remote disable` only switches it off, so it stays listed and can be switched back on there.
  - Windows: an `Aivin` value under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, listed as "AIVIN Bot" (publisher Aivin Labs); the Start menu entry has the same name.
    `Aivin.exe` is compiled on your computer by the C# compiler that comes with Windows (.NET Framework), so nothing is downloaded.
    If that compiler is blocked, `aivin remote enable` falls back to the "Aivin Remote" scheduled task (not shown in Task Manager).
  - macOS: the LaunchAgent `~/Library/LaunchAgents/com.aivin.remote.plist` opens `Aivin.app`, so Login Items lists it as "Aivin". If
    you switch it off in Login Items, Aivin's own menu may still show it as on (macOS does not let apps read that switch).
  - Linux: `~/.config/autostart/aivin.desktop` (switched off = `Hidden=true` / `X-GNOME-Autostart-enabled=false`). Without a graphical
    session (servers, SSH), `aivin remote enable` keeps using the systemd user service as before.
- **Linux without a tray icon**: GNOME shows tray icons only with the AppIndicator extension (Ubuntu has it). Without python3's
  AppIndicator binding (`sudo apt install gir1.2-ayatanaappindicator3-0.1` on Ubuntu / Debian), Aivin still runs in the background,
  just without an icon - connect it with `aivin remote start --code <code>` once.
- Running `aivin remote enable` again replaces the scheduled task, Startup-folder script or older LaunchAgent / autostart entry made by
  older aivin versions.
- **Open with AIVIN Bot** (Windows): install also adds "Open with AIVIN Bot" to the right-click menu (Windows 11: "Show more options")
  and to "Open with" for `docx doc odt rtf xlsx xls xlsm ods csv pptx ppt odp pdf md txt` - see [`aivin open`](#aivin-open-files). Only
  `HKCU\Software` is written (no admin). Windows doesn't let apps make themselves the default, so to open those files with a double-click
  either pick Open with → AIVIN Bot → "Always", or run `aivin desktop defaults` to go straight to AIVIN Bot's page in Settings → Default
  apps. For a whole company, `aivin desktop defaults --export-xml <file> [--all]` writes a file IT can push with the Group Policy "Set a
  default associations configuration file" or Intune (`md txt csv` by default, `--all` adds Office formats).
- **Share with AIVIN Bot** (Windows): right-click any file or folder (one or many) → "Share with AIVIN Bot", or Send to → AIVIN Bot.
  The items are attached to the bot's chat box on screen, the same as dropping them on the mascot (see [`aivin share`](#aivin-share-paths)).
- **Work here with AIVIN Bot** (Windows): right-click the empty space inside a folder, or the folder itself. The folder becomes the bot's
  working folder: a chip above the chat box shows it, every question you type goes out with it, and it stays across restarts until you
  click × on the chip. If the folder is outside the folders Aivin may use, a dialog on this computer asks first; once you allow it, Aivin can
  read, write and run commands there. Take that back with `aivin remote forget-folder <path>`. Network folders can't be used. Live voice
  conversations don't use the working folder.
- Machines that installed Aivin earlier and only auto-update get all these menu items without reinstalling: each time `aivin remote start`
  starts, it rebuilds `Aivin.exe` if its code changed, rewrites the registry entries if they changed or were removed, and adds the
  Send to shortcut if it's missing.

## `aivin uninstall` (Windows)

Removes Aivin from this computer: the app and everything `aivin desktop uninstall` removes, the `aivin` command and its PATH entry, and this
computer's connection to your account (device token, sign-in key). `aivin desktop install` also adds **AIVIN Bot** to Programs & Features and
Settings → Apps, and uninstalling there does the same thing after asking whether to delete your data.

```bash
aivin uninstall                # asks first
aivin uninstall --yes          # keeps your data in .aivin
aivin uninstall --yes --delete-data
```

Your data in `.aivin` (the bot's memory, file copies kept for undo, browser sign-ins, logs) stays unless you choose to delete it; deleting cannot
be undone. If you weren't signed in on this computer or the server can't be reached, the computer stays listed on your account as offline, with no
token left here; revoke it in Aivin if you want it gone. An install from npm keeps the command: run `npm rm -g @aivin-labs/cli`.

## `aivin share <paths...>`

Attaches files or folders to the AIVIN Bot chat box on this computer, the same as dropping them on the mascot. Type your question and
they go with it (up to 10 items). This needs `aivin remote start` running, and requests older than 2 minutes are dropped. On Windows,
right-click → "Share with AIVIN Bot" does the same thing and also starts the tray app if it isn't running.

## `aivin open <files...>`

Opens files from this computer in your Aivin Drive: uploads each file to your personal workspace (or `--workspace <id>`) and opens it
in the Aivin editor in your browser. The Drive copy is the one you work on from then on:

- the **same content** opened again reopens the same Drive file (with whatever you changed there) - matched by sha256 in
  `~/.aivin/opened-files.json`;
- a file that **changed on this computer** is uploaded as a new Drive file - the earlier Drive copy is never overwritten.

```bash
aivin open contract.docx report.pdf
aivin open budget.xlsx --workspace <id>
aivin open notes.md --tab          # a normal browser tab instead of its own window
aivin open notes.md --print        # print the Drive link instead of opening anything
```

Files open in their own window (no address bar or tabs) when your default browser is Chromium-based (Edge, Chrome, Brave), since that is
where your Aivin sign-in lives. With any other default browser they open in a normal tab.

**Not signed in (or the saved key was revoked): view only.** Nothing is uploaded to your Drive. `aivin open` serves a read-only page from
this computer (`127.0.0.1`, random path) and keeps running until you close that window:

- `.pdf`, `.md`, `.txt`, `.csv` are shown straight from this computer.
- Office files (`docx doc odt rtf xlsx xls xlsm ods pptx ppt odp`) are converted to PDF by the Aivin server, which does not keep the
  file. The page asks first; "Don't ask again on this computer" is saved in `~/.aivin/open-settings.json`. Servers that turned this off
  answer "sign in to open it". The PDF is kept on this computer in `~/.aivin/preview-cache/` (by file content, up to 500 MB, unused
  copies removed after 30 days), so opening the same unchanged file again shows it at once without sending anything.
- **Sign in to edit and use AI** runs the browser sign-in of `aivin login`, uploads the file to your Drive and switches the same window to
  the editor.

Opened from Explorer, `Aivin.exe --open "<file>"` runs this command hidden (no console window) and shows a system notification while it
uploads, or when it fails (e.g. not signed in - run `aivin login`). Needs a server that accepts CLI API keys on Drive upload (Aivin
backend from 04/11/2026).

## `aivin update`

Updates the standalone `aivin` (installed with `install.ps1` / `install.sh`) from the same download site as the installer:
reads `latest.txt`, checks the release's Ed25519 signature (`SHA256SUMS.sig`, verified against the release keys built into aivin -
an unsigned or wrongly signed release is refused before its build is even downloaded), downloads that release's build for this
computer, checks it against the signed `SHA256SUMS`, makes sure the new build starts (`--version`, run without your API key or tokens
in its environment), then replaces the installed file. The previous file is kept as `aivin.prev` / `aivin.exe.prev` until the new one
has run fine.

```bash
aivin update                 # install the latest release
aivin update --check         # only tell whether a newer release exists
aivin update --to v1.0.8     # install a specific release (also goes back)
aivin update --auto off      # stop background updates of `aivin remote start` on this computer (on: turn them back on)
```

- npm installs are not replaced; you get the `npm i -g @aivin-labs/cli@latest` command instead.
- The build is streamed to disk while its SHA-256 is computed and it is unpacked, with size caps on both the download and the
  unpacked file - nothing large is held in memory, and an oversized or tampered download stops the update without touching the
  installed file.
- The download site comes only from this computer's environment, never from the Aivin server or a file: `AIVIN_DOWNLOAD_ROOT`
  (e.g. an internal mirror - it does not need to be trusted, the signature still is checked), else `https://get.aivin.vn`. Only
  `https` is accepted (plain `http` only to this computer itself), redirects included.
- Releases can be rolled out to a share of running computers first (`rollout.json` on the download site); `aivin update` run by
  hand ignores that.
- Turn background updates off for one run with `aivin remote start --no-auto-update`, or with `AIVIN_AUTO_UPDATE=0`.

## `aivin do <agent_nickname> <mission>`

Has a specific agent start a background mission toward a free-text goal (`POST /agent/start-work`),
not a specific deployed plugin. The agent runs the mission on its own, checking in via the
progress stream (see below); this is the CLI-native equivalent of typing into the platform's chat
and choosing which AI Staff agent should handle it.

```
Options:
  --workspace <id>  Workspace id to run in (default: your personal workspace)
  --project <id>    Project id within the workspace
  --no-watch        Fire the mission and return immediately - skip streaming live progress
```

```bash
aivin do supportbot "Summarize today's support tickets and post the summary to #digest"
```

- `<agent_nickname>` is matched against the resolved workspace's already-installed agents (by
  nickname, name, or id). Omit either argument and you'll be prompted interactively - the mission
  prompt if only the agent is given, or a picker over the workspace's agents if only the mission is
  given (in a non-interactive shell, both are required up front).
- If the nickname doesn't match anything in the workspace, or the workspace has no agents at all
  yet, you're offered a choice: search & install one from the marketplace, or create a brand new
  one - so `aivin do` never dead-ends on an empty workspace (see `aivin agent install`/`aivin agent
  make` below, which this reuses).

By default it then streams the mission's live progress in the terminal (same realtime channel
`aivin plugin logs` uses under the hood) until the run finishes or you press Ctrl+C - pass
`--no-watch` to just fire it and return immediately instead.

If `--workspace` is omitted, it runs in your **personal workspace** (the platform always resolves
that first when no workspace is given).

### `aivin do job <description>`

Creates a new **automation job** - recurring background work on a cron-style schedule, independent
of any single chat/mission invocation (`POST /automation/jobs/create`).

```
Options:
  --workspace <id>      Workspace id to create the job in (default: your personal workspace)
  --project <id>        Project id within the workspace
  --agent <id>          Agent id the job runs as (default: the workspace's default agent)
  --schedule <condition>  Natural-language schedule, e.g. "every Monday at 9am" (default: let the
                         platform infer one)
```

```bash
aivin do job "Compile last week's support tickets into a summary and post it to #digest"
aivin do job "Send a daily standup reminder" --schedule "every weekday at 9am"
```

If `--schedule` is omitted, the platform infers a cadence (or falls back to manual) from the
description itself - pass it explicitly if you already know the cadence, to skip the extra
inference call.

## `aivin task [description]`

Creates a new task (`POST /task/create`) from a plain-language description - the description
becomes both the task's title (truncated if long) and its full content.

```
Options:
  --workspace <id>  Workspace id to create the task in (default: your personal workspace)
  --project <id>    Project id within the workspace
  --assignee <userId>  User id to assign the task to (default: unassigned)
```

```bash
aivin task "Follow up with the customer about their refund request"
```

`aivin task` also has subcommands for the rest of the task lifecycle:

```
Commands:
  list [options]          List tasks in a project
  mine [options]          List tasks assigned to you in a project
  get [options] [id]      Get a task by id (--json prints one normalized JSON object)
  attachment [options] [id]  Print the text content of a task attachment
  update [options] [id]   Update a task
  delete [id]             Delete a task
```

```bash
aivin task list --status todo                          # list open tasks in your first project
aivin task list --project <id> --assignee <userId>      # filter by project/assignee
aivin task mine                                          # tasks assigned to you
aivin task get <id> --json                               # normalized single-line JSON (title, status, priority, assignee, due_at, comments[], attachments[])
aivin task attachment <id> --attachment=<idOrName> --max-bytes=12000
aivin task update <id> --status done                     # move a task to done
aivin task update <id> --title "New title" --priority high
aivin task delete <id>
```

## `aivin store`

Read and save shared LightCode key-value notes in a project store (`GET/POST /datastore/store/*`, fixed source `"lightcode"`). Every key is normalized under the `lightcode/` prefix so LightCode notes never collide with other plugins/agents; there is intentionally no delete command.

```bash
aivin store get --project=<id> --key=decisions/auth --json
aivin store set --project=<id> --key=decisions/auth --value="JWT + refresh token" --json
aivin store list --project=<id> --prefix=lightcode/ --json
aivin store search --project=<id> --query="JWT" --prefix=lightcode/ --json
```

`list --since=<ISO>` returns only notes updated after that time, **oldest first** (at most 100), plus `has_more`. While `has_more` is `true`, call again with `--since` set to the last item's `updated_at`. Notes sharing one timestamp are never split across pages, so a page can exceed `--limit` only when more than `--limit` notes share a timestamp. For periodic pulls, step the cursor back a few seconds and de-duplicate by `key`. A server without this feature makes the command fail instead of returning unfiltered notes.

`search` matches by meaning and by keyword across all LightCode notes of the project.

`list`/`mine` are scoped to a single project (the backend's real `/task/:projectId/list` route) -
`--project` defaults to the resolved workspace's first project, and throws if it has none (a
Personal workspace typically has no projects; pass `--project <id>` explicitly, or run
`aivin workspace` to find one).

## `aivin file search`

Find the passages in one project's files that answer a question.

```bash
aivin file search --project=<id> --query="refund rules" --limit=3 --max-chars=2000 --json
```

Prints `{query, project_id, items: [{file_id, file_name, chunk_index, text, score}], count}`. `--limit` is 1-20 (default 3). `--max-chars` caps the total passage text, 200-20000 (default 2000). Only files you can view that sit in the project's folder (or carry its project id) are searched.

## `aivin brain search`

Read-only search of a project's long-term memory: what AIVIN has learned (`knowledge`) or its cause-and-effect records (`causality`).

```bash
aivin brain search --kind=knowledge --project=<id> --query="refund policy" --limit=3 --json
aivin brain search --kind=causality --project=<id> --query="why did churn rise" --json
```

Prints `{kind, query, project_id, items: [{id, text, source?, score, confidence?}], count}` (`confidence` only for `causality`; `text` is capped at ~700 chars). `--limit` is 1-5 (default 3). Calls `POST /memory/project-search` with your login/API key. Scope: the workspace that holds the project (you must be able to open the project), plus your own private records and your organization's shared ones - never another user's private records or another organization's. Superseded knowledge is skipped. Nothing is written, reinforced or deleted.

## `aivin doc`

Hand off business document drafting or redesign/editing to AIVIN Drive's AI authoring engine (Doc, Sheet, Slide, Markdown, plain text) with verified project facts and source materials, and receive the Drive link immediately while AIVIN works in the background.

```bash
aivin doc create -p "Draft a 3-year business plan" -e docx -n "Business Plan" --grounding-file facts.md --material pricing.md --json
aivin doc edit <fileId> -p "Redesign the slides with stronger visuals and layout" --workspace <wsId> --grounding-file facts.md --material brief.md --json
```

- `create` calls `POST /fileshare/:workspaceId/handoff-create` and returns `{url, fileId, workspaceId, folderId?, name, extension, status: "generating"}`.
- `edit [fileId]` (or `--file <id>`) calls `POST /fileshare/:workspaceId/handoff-edit` and returns `{url, fileId, workspaceId, folderId?, name, extension, status: "editing"}`. Supported formats: `docx`, `doc`, `md`, `txt`, `xlsx`, `xls`, `pptx`, `ppt` (read-only/media formats like PDF/images/video are rejected, as are files currently processing or without edit permission).
- Both accept `-w/--workspace <id>` (default: personal workspace), `--grounding <text>`, `--grounding-file <path>`, repeatable `--material <path>` (up to 12 UTF-8 files, each capped at 40,000 chars), `--lang <lang>`, `--json`, and `--print`.
- Materials must be UTF-8 text: a binary file (pdf/docx/image) is now **rejected with a clear error** instead of being sent as garbage — extract its text first.

### Document Job: follow a handoff to the end (04/12/2026)

Every `create`/`edit` opens a **Document Job** on AIVIN (`queued → running → needs_input → ready | failed`). The result also carries `jobStatus`. Use these commands to follow it:

```bash
aivin doc create -p "Draft a services contract" --interactive --json     # → {fileId, ...}
aivin doc wait <fileId> --json                                           # exit 0 ready, 2 failed, 3 needs_input, 4 timed out
aivin doc answer <fileId> -a "0=Minh An Co." -a "1=12 months"            # only when status is needs_input
aivin doc status <fileId>                                                # one-shot state + quality report
aivin doc export <fileId> --format docx -o ./contract.docx               # download the finished file
```

- `--interactive` (create, docx/md only): AIVIN may pause and ask clarifying questions for missing required facts instead of guessing. Without it the old behaviour is kept (never asks).
- `status`/`wait` print `{status, kind, questions?, hil_questions?, report?, error?, export_path?}`. `report` = `{assumptions_made, missing_info, left_blank, legal_conflicts, run_notes, applied?, failed?}` — what AIVIN decided on its own and what is still missing; read it and report it to the user.
- `answer`: `-a "<index>=<text>"` (0-based question index, repeatable); no `-a` = use the default for every question. At most 3 clarification rounds per job.
- Endpoints: `GET /fileshare/:ws/handoff/:fileId/status`, `POST .../answer`, `GET .../export?format=`. A file with an unfinished job rejects a new handoff (409).
- Sheet/Slide handoffs have a job (status/report) but do not pause for questions yet.

## `aivin workspace`

Interactive picker: lists your workspaces (personal workspace first), lets you select one, then
lists that workspace's projects so you can pick the corresponding one - printing the resolved
`--workspace`/`--project` ids to pass to `aivin do`/`do job`/`task`.

```
Options:
  --plain  Print a flat list instead of the interactive picker (for scripts/CI)
```

```bash
aivin workspace
```

Non-TTY contexts (scripts, CI, piped output) or `--plain` print a flat listing instead of the
interactive prompts.

## `aivin agent`

Search the AI Staff marketplace, install an agent into a workspace, create a brand new one, or
publish one you own. `aivin do` calls into the same install/create flows automatically when it
can't resolve `<agent_nickname>`.

```
Commands:
  search [options] [query]     Search the AI Staff marketplace for an agent
  install [options] [query]    Search the marketplace and install an agent into a workspace
  make [options]                Create a brand new AI Staff agent
  ensure-lightcode [options]   Make sure you have your personal LightCode agent (idempotent)
  publish [options] [agentId]  Publish an agent you own to the marketplace
```

```bash
aivin agent search "customer support"                    # browse the marketplace
aivin agent install "customer support"                    # search + pick + install into your personal workspace
aivin agent install --workspace <id>                      # no query - opens the same interactive picker `aivin do` uses
aivin agent make --name "Ada" --nickname ada --email ada@example.com --bio "Support triage bot"
aivin agent publish <agentId>                             # make an agent you own visible in the marketplace
aivin agent ensure-lightcode --json                      # {"agent_id":"…","name":"…","created":true|false}
```

- `install`/`make` default to your personal workspace when `--workspace` is omitted.
- `make` calls `POST /ai-staff/create`; passing the target workspace at creation time auto-installs
  the new agent there too (no separate `install` call needed).
- `ensure-lightcode` calls `POST /ai-staff/ensure-lightcode` and is what LightCode runs when you press "Sync with AIVIN".
  It is non-interactive and idempotent: one personal agent per user (placed in your Personal workspace, private to it);
  running it again returns the same agent with `created: false`. `--json` prints exactly one object on stdout. Not signed in,
  network errors, a server without the endpoint (404) or with the feature off (503) exit non-zero with the reason on stderr.
- `publish` is a two-step platform operation under the hood (`POST /ai-staff/update` with
  `is_published: true`, then `POST /ai-staff/push` to promote the workspace's local copy to the
  shared master) - both scoped to the workspace the agent actually lives/was authored in.

## `aivin project`

Create, rename, or delete a project within a workspace (the backend has no separate "list projects"
endpoint - use `aivin workspace` to browse a workspace's existing projects).

```
Commands:
  create [options] [name]  Create a new project in a workspace
  update [options] [id]    Update a project (currently: rename)
  delete [options] [id]    Delete a project
```

```bash
aivin project create "Q3 Launch"
aivin project update <id> --name "Q3 Launch (renamed)"
aivin project delete <id>
```

All three default to your personal workspace when `--workspace` is omitted.

## Environment variables

`aivin login` saves your key once to `~/.aivin/credentials` and every plugin project on the
machine picks it up automatically - there's no per-project credential to manage.

| Variable            | Used by                                          | Default                     | When you'd touch it                                          |
| -------------------- | -------------------------------------------------- | ----------------------------- | ---------------------------------------------------------------- |
| `SDK_ENDPOINT`  | SDK calls, `aivin start`                   | `sdk.aivin.cloud:443`      | Point `main()`'s SDK calls at a local/dev/staging backend instead of production. Staging: `sdk.aivin.vn:50052` (dedicated Cloudflare Tunnel TLS port - production goes through a load balancer on the standard 443 port instead, a different setup). |
| `AIVIN_BASE_URL`     | `deploy`, `test`, `plugin make/convert/trigger`, `login --basic` | `https://api.aivin.cloud`    | Only for a self-hosted or staging instance. Staging: `https://api.aivin.vn`. |
| `AIVIN_WEB_URL`      | `login` (browser flow)                             | `https://app.aivin.cloud`  | Only for a self-hosted or staging instance.                   |
| `LOCAL_TEST_PORT`    | `aivin start`                                       | `4001`                       | Only if `4001` is already taken on your machine.              |
| `LOCAL_TEST_HOST`    | `aivin start`                                       | `127.0.0.1`                  | Loopback-only by default (`/invoke` has no auth) - only widen this if you deliberately want another device on your network to reach it. See [sdk repo's SECURITY.md](https://github.com/aivin-labs/AIVIN-SDK/blob/main/docs/SECURITY.md). |
| `AIVIN_SANDBOX_WORKER` | `aivin start`, deployed containers                | `false`                      | Set `true` to run `src/main.ts` inside an isolated `worker_threads.Worker` (no direct access to the container's secret, restricted fs/child_process) instead of loading it in-process. Off by default - see [sdk repo's worker-sandbox.md](https://github.com/aivin-labs/AIVIN-SDK/blob/main/docs/draft/plugins/worker-sandbox.md). |

Everything else (`SDK_SECRET`, `SDK_GRPC_SERVER_BIND`, `SDK_GRPC_TLS`, `NODE_ENV`, ...) is
either injected automatically inside a deployed container or has a working zero-config default -
not something you're expected to set by hand.

## See also

- [GETTING_STARTED.md](./GETTING_STARTED.md) - the narrative walkthrough these commands fit into
- [MANIFEST.md (sdk repo)](https://github.com/aivin-labs/AIVIN-SDK/blob/main/docs/MANIFEST.md) - every `manifest.json` field, including MCP proxy plugins
- [PLUGIN_DEVELOPMENT_GUIDE.md (sdk repo)](https://github.com/aivin-labs/AIVIN-SDK/blob/main/docs/PLUGIN_DEVELOPMENT_GUIDE.md) - writing and testing a handler
- [SDK.md (sdk repo)](https://github.com/aivin-labs/AIVIN-SDK/blob/main/docs/SDK.md) - everything the SDK exposes inside `main()`

## `aivin automation`

Set up a scheduled AIVIN task in reviewable steps. All subcommands accept `--json`. Requires a server that has these routes — an older
server answers "does not support \`aivin automation\` yet" and nothing is created or sent.

```bash
aivin automation draft --project <id> --ref <your-key> --prompt "..." [--schedule "..."] [--facts-key <key>] [--workspace <id>] [--agent <id>]
aivin automation get <id>
aivin automation preview <id>                                   # composes the message, sends nothing
aivin automation test <id> --to <recipient> --revision <rev>    # sends once; exit 1 when not verified
aivin automation activate <id> --revision <rev>
aivin automation pause <id>
aivin automation channels <id>                                  # which channels the job needs, connected or not
aivin automation resume <id>                                    # turn a paused, previously approved job back on
aivin automation run <id> --revision <rev>                      # run once now; can REALLY send; a draft is refused
```

`draft` never schedules, runs or sends; the same `--ref` returns the same job. `--revision` comes from the last `get` / `preview`: if the
job changed since, `test` and `activate` are refused. Tasks that need tools while running cannot be previewed.

`draft`, `preview` and `test` run in the background on the server: the CLI checks back until the result is ready (3 minutes for
`draft` / `preview`, 10 for `test`). If it stops waiting, run the same command again.
