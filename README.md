# CCode-Kit
**English (original)** · [Deutsch](README.de.md)

Use the free CCode models in the coding assistant of your choice through a local proxy.

The kit starts a small proxy on your machine. Your assistant talks to that proxy with a local API key, and the proxy forwards each request to CCode with one of your own CCode API keys. You keep your assistant and spend your existing CCode allowance. The proxy speaks OpenAI Chat Completions and Anthropic Messages, so clients for those APIs use a base URL, the local API key and a model ID.

## Step 1 — Check what you need

- One or more CCode API keys of your own.
- [Node.js 24 or newer](https://nodejs.org/). Check with `node --version`. The installer in Step 2 checks it too.
- A coding assistant or client that speaks OpenAI Chat Completions (`POST /v1/chat/completions`) or Anthropic Messages (`POST /v1/messages`).

The kit has no npm dependencies. The proxy and background service have been checked live on Linux; macOS and Windows integration has been tested with simulated system commands, not on those systems.

## Step 2 — Install the kit

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/ZepiGit/CCode-Kit/main/install.sh | sh
```

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/ZepiGit/CCode-Kit/main/install.ps1 | iex
```

The installer checks for Node.js 24 or newer and npm, then installs the kit. In an interactive terminal it starts the setup from Step 3; otherwise it prints the command to run later. If npm's global folder is not writable for you, the macOS and Linux installer installs into `~/.local` instead of using sudo. When `~/.local/bin` is not on your `PATH`, it prints the line that adds it. The scripts are [install.sh](install.sh) and [install.ps1](install.ps1); read them first if you like.

The kit installs two commands that do the same thing: `cckit` and its alias `ccode-kit`.

<details>
<summary>Install with npm or from a clone instead</summary>

```sh
npm install -g github:ZepiGit/CCode-Kit
```

Or from a clone:

```sh
git clone https://github.com/ZepiGit/CCode-Kit.git
cd CCode-Kit
npm install -g .
```

`npm link` works too. Run `npm test` in the clone to run the test suite. Then start the setup:

```sh
cckit setup
```

The installers read two environment variables. `CCKIT_REF` installs another branch, tag or commit than `main`. `CCKIT_NO_SETUP=1` skips the setup at the end. On macOS and Linux, put the variable in front of `sh`. In PowerShell, set it before the command:

```sh
curl -fsSL https://raw.githubusercontent.com/ZepiGit/CCode-Kit/main/install.sh | CCKIT_NO_SETUP=1 sh
```

```powershell
$env:CCKIT_NO_SETUP = '1'; irm https://raw.githubusercontent.com/ZepiGit/CCode-Kit/main/install.ps1 | iex
```

</details>

## Step 3 — Run the setup

The installer starts the guided setup for you. To run it again later, for example to add a key, use:

```sh
cckit setup
```

The setup needs an interactive terminal. Move with the arrow keys (or `k` and `j`), confirm with Enter or pick an option directly with 1–9. In a multiple-choice list, Space toggles an entry. Ctrl-C stops the setup. `NO_COLOR=1` disables colored output. It asks about three things, in this order:

1. **CCode API keys.** Paste a key at the hidden prompt. The setup checks it with CCode and stores it as `key-1`, `key-2` and so on. It does not store a key CCode refuses with an HTTP 4xx answer. Network errors, timeouts, rate limits (HTTP 408 and 429), server errors or unusable answers save the key with a warning. An empty entry or a key with spaces or non-ASCII characters is not stored and brings you back to the menu. After each key, choose `Add another key` or `Continue`. When keys are stored already, the setup lists them first.
2. **Start automatically.** Choose `Yes, start it automatically` to run the proxy in the background whenever you log in, or `No thanks, I'll handle that myself.` to start it yourself. When the system cannot start the proxy automatically, the setup says why and skips the question.
3. **Coding assistants.** The setup looks for the assistants listed in Step 5. Choose `Add <assistant>` to write its provider entry, or `Finish setup`. When the setup finds several, it offers `Add all N: …`, `Choose individually` and `Finish setup`.

The summary lists the models CCode offers for your keys, the connection details and the most useful commands (shortened here):

```text
Setup complete.

Models (7)
  glm-5.3-free
  glm-5.4-free
  …

Connection
  Base URL   http://127.0.0.1:8467/v1
  Anthropic  http://127.0.0.1:8467
  API key    cckit_<your local proxy key>
  Proxy      running in the background, starts automatically

Commands
  cckit restart                    Restart the background proxy
  cckit stop                       Stop the background proxy
  cckit connection                 Show base URLs and API key again
  cckit models                     List the current models
  cckit limits                     Show plan, limits and resets for each key
  cckit keys add/remove <label>    Add or remove a CCode API key
  cckit autostart status           Background start: enable | disable | status
  cckit harness list               Coding assistants: list | add <id> | remove <id>
  cckit setup                      Run this setup again
```

Without autostart, the `Proxy` line reads `not running — start it with: cckit start` and the command list begins with `cckit start`. `cckit stop` and `cckit restart` always remain in the list, but control only the background proxy.

The setup keeps your keys. When autostart is already on, it attempts a restart with the current keys without asking again. It refreshes its existing assistant entries and offers newly detected assistants; a busy new port leaves the old proxy unchanged and skips assistant changes.

### Set up by hand

On a server or in a script without a terminal, `--stdin` reads the key from a pipe. Choose a label and supply your key as `CCODE_API_KEY`:

```sh
printf '%s\n' "$CCODE_API_KEY" | cckit keys add main --stdin
```

In a terminal, you can use the hidden prompt instead:

```sh
cckit keys add main
```

Repeat with other labels for more keys. Unlike setup, `keys add` stores the key without checking it with CCode; labels cannot contain whitespace or control characters, and keys consist of printable ASCII characters without spaces.

Start the proxy. It runs in the foreground until you press Ctrl-C:

```sh
cckit start
```

```text
CCode-Kit proxy is running.
Chat Completions base URL: http://127.0.0.1:8467/v1
Anthropic Messages base URL: http://127.0.0.1:8467
Run "cckit connection --port 8467" to print the base URLs and local API key.
The model catalog refreshes automatically; stored key changes need a restart.
```

In a second terminal, print the connection details:

```sh
cckit connection
```

```text
Chat Completions base URL: http://127.0.0.1:8467/v1
Local API key: cckit_<your local proxy key>
Anthropic Messages base URL: http://127.0.0.1:8467
```

To start the proxy in the background at login instead of in a terminal, run `cckit autostart enable`.

## Step 4 — Send a first request

The proxy must be running, either in the background (autostart) or in a terminal started with `cckit start`.

```sh
curl -sS http://127.0.0.1:8467/v1/chat/completions \
  -H "Authorization: Bearer cckit_<your local proxy key>" \
  -H "content-type: application/json" \
  -d '{"model":"glm-5.3-flash-free","messages":[{"role":"user","content":"Reply with ok"}]}'
```

A JSON reply containing `ok` shows that your key, the proxy and CCode work together. `GET /v1/models` lists the models you can use.

## Step 5 — Use it in your assistant

The setup can write the provider entry for OpenCode, OMP, pi, Continue and Goose. To add, refresh or remove an entry later, use the `cckit harness` commands with the assistant's ID (`opencode`, `omp`, `pi`, `continue` or `goose`):

```sh
cckit harness list              # supported assistants: detected, added
cckit harness add opencode      # add the entry, or refresh it
cckit harness remove opencode   # remove it again
```

An entry registers the proxy as an OpenAI-compatible provider in the assistant's own configuration file. OpenCode, OMP, pi and Goose get a provider with the ID `ccode-kit`. Continue has no custom provider IDs; there the kit adds one model entry per model to `~/.continue/config.yaml`, named `<model id> (CCode-Kit)` with `provider: openai`, after your own models.

An entry holds the base URL, the local key in plain text and the models CCode offered at that moment. The model list does not update itself: run `cckit harness add <id>` or `cckit setup` again to refresh it. The kit overwrites its own entry each time it refreshes it, so make your own changes outside of it. The paths in the table below also apply to `cckit harness remove`; use the same environment variables as when adding.

<details>
<summary>Assistant model settings and configuration files</summary>

The entry caps maximum output at 32000 tokens or the model's smaller limit. This keeps CCode's streaming credit reservation small; the context window stays unchanged. Refresh older entries once with `cckit harness add <id>` or `cckit setup` to apply this cap too.

| Assistant | Names and reasoning controls |
| --- | --- |
| OpenCode | Catalog display name, falling back to the model ID; variants for advertised effort levels. OpenCode 2 ignores the legacy reasoning flag and may offer its own default efforts for models without catalog reasoning controls. |
| OMP (Oh My Pi) | Display name, reasoning yes/no and supported advertised effort levels. Its OpenAI-compatible transport cannot switch reasoning off. |
| pi | Display name, reasoning yes/no and an advertised thinking-level map; `off` is enabled only when CCode lists the `none` mode. |
| Goose | Model ID and reasoning yes/no, without an effort selector or separate model display name. |
| Continue | Entry name `<model id> (CCode-Kit)`; no reasoning metadata. |

Missing catalog reasoning data writes no setting; explicit `null` becomes `reasoning: false` in assistants that support it. These settings are a snapshot, not a live synchronization.

`~` means your home directory, `%USERPROFILE%` on Windows:

| Assistant | Default file | Location overrides |
| --- | --- | --- |
| OpenCode | `~/.config/opencode/opencode.json`; existing `opencode.jsonc` takes precedence | `OPENCODE_CONFIG` sets the file; otherwise `OPENCODE_CONFIG_DIR` sets its directory; otherwise `XDG_CONFIG_HOME/opencode`. |
| OMP | `~/.omp/agent/models.yml`; existing `models.yaml` is used when `models.yml` is absent | `PI_CODING_AGENT_DIR` sets the agent directory. |
| pi | `~/.pi/agent/models.json` | `PI_CODING_AGENT_DIR` sets the agent directory. |
| Continue | `~/.continue/config.yaml` | `CONTINUE_GLOBAL_DIR` sets the directory. |
| Goose | macOS/Linux: `~/.config/goose/custom_providers/ccode-kit.json`; Windows: `%APPDATA%\Block\goose\config\custom_providers\ccode-kit.json` | Absolute `GOOSE_PATH_ROOT` sets the root with `config/custom_providers` below it; otherwise absolute `XDG_CONFIG_HOME` sets the macOS/Linux config root. Windows falls back to `~/AppData/Roaming` when `APPDATA` is absent. |

OMP and pi share the override variable; set it for the assistant you are configuring. While both point at the same folder, the setup and `cckit harness list` count only the assistant whose own file is there as detected (`models.yml` for OMP, `models.json` for pi); `cckit harness add <id>` still works for either. If OMP has only a legacy `models.json`, start OMP once to migrate it. Continue requires migration of an existing `config.json` to YAML before the kit creates `config.yaml`.

</details>

Before changing an existing file with your settings, the kit saves the original beside it as `<file>.cckit-backup` and prints the path. Files containing only the kit's entry need no backup. The kit changes only its own entry and refuses files it cannot edit safely, with a reason. If the file already holds an entry that the kit did not write under the same ID (for Continue, a model whose name ends in `(CCode-Kit)`), the kit stops with an error and leaves the file alone. `cckit harness remove` puts the file back exactly as it was when nothing else in it has changed since (a file the kit created is deleted); otherwise it removes only the kit's entry.

Goose keeps its entry in a file of its own, `custom_providers/ccode-kit.json` in Goose's config folder (by default `~/.config/goose` on macOS and Linux). If another editor removes the kit's ownership marker, the kit no longer recognizes the file as its own. Rename or move the file, then run `cckit harness add goose` again if you want to restore the kit entry.

Every other client that accepts a custom OpenAI Chat Completions provider takes three values, which you enter by hand:

| Setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:8467/v1` |
| API key | the local key from `cckit connection` |
| Model | one of the IDs from `GET /v1/models` |

On 2026-11-30 CCode offered these seven free models: `glm-5.3-free`, `glm-5.4-free`, `glm-5.3-flash-free`, `kimi-k3.1-pro-free`, `deepseek-v4.1-flash-free`, `qwen-4-max-free` and `qwen-3.8-max-free`. `qwen-4-max-free` was listed but temporarily switched off that day (`model_unavailable`). A catalog entry does not guarantee a successful response. The proxy refreshes its catalog automatically.

### Anthropic clients and Claude Code

Configure these three values by hand for Anthropic clients; the base URL has no `/v1` because the client appends `/v1/messages`:

| Setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:8467` |
| API key or auth token | the local key from `cckit connection` |
| Model | one of the IDs from `GET /v1/models` |

For example, start Claude Code for one session in a POSIX shell:

```sh
ANTHROPIC_BASE_URL=http://127.0.0.1:8467 \
ANTHROPIC_AUTH_TOKEN='cckit_<your local proxy key>' \
ANTHROPIC_MODEL=glm-5.3-flash-free \
ANTHROPIC_DEFAULT_HAIKU_MODEL=glm-5.3-flash-free \
ANTHROPIC_DEFAULT_SONNET_MODEL=glm-5.3-flash-free \
ANTHROPIC_DEFAULT_OPUS_MODEL=glm-5.3-flash-free \
claude
```

`ANTHROPIC_DEFAULT_HAIKU_MODEL` also selects the small model used for background calls ([Claude Code reference](https://code.claude.com/docs/en/env-vars)). `ANTHROPIC_DEFAULT_SONNET_MODEL` and `ANTHROPIC_DEFAULT_OPUS_MODEL` map those aliases to a free model too, so subagents or `/model` choices do not send unknown `claude-*` IDs. Claude Code prints a harmless notice that it does not recognize the model and assumes a 1M-token window; each model's real window is `context_window` in `GET /v1/models`. This is manual configuration: `cckit harness` has no Claude Code entry. Compatibility depends on the client and model.

Send `max_tokens` on the Messages route too: without a cap, one streamed request reserves the whole 5-hour window until it ends. `count_tokens` returns CCode's estimate, not a guaranteed exact token count. Errors on the Anthropic route have Anthropic's error shape. The OpenAI Responses API is still not offered.

## The proxy

Endpoints: `GET /v1/models`, `GET /v1/models/<id>`, `POST /v1/chat/completions`, `POST /v1/messages` and `POST /v1/messages/count_tokens`. All accept the local key through `Authorization: Bearer` or `x-api-key`.

```sh
cckit setup                  # guided setup: keys, autostart, assistants
cckit start                  # start in the foreground on 127.0.0.1:8467
cckit start --port 9000      # start on another port
cckit connection             # print base URLs and local key
cckit models                 # list the models CCode offers for your keys
cckit limits                 # show plan, limits and resets for each key
cckit keys list              # list key labels, never the keys
cckit keys add <label>       # store a key under a label
cckit keys remove <label>    # remove a key
cckit autostart enable       # start in the background at login
cckit autostart disable      # stop it and remove the autostart entry
cckit autostart status       # show whether it is enabled and running
cckit restart                # start or restart the background proxy
cckit stop                   # stop the background proxy; leave autostart on
cckit harness list           # list supported assistants
cckit harness add <id>       # add or refresh an assistant's entry
cckit harness remove <id>    # remove the entry again
```

Use `cckit limits` to query CCode directly for each key's plan, expiry, rate limits and credit windows, even while the proxy is stopped. Example for a stored key labeled `main`:

```sh
cckit limits
```

```text
main
  Plan      free · key expires 2026-12-30 14:08 UTC
  Rate      30 requests/minute · 4 at the same time
  5 hours   0 of 2 credits used · not started
  Week      0.21 of 5 credits used · resets in 6 d 21 h 26 min
  Month     0.21 of 10 credits used · resets in 29 d 21 h 26 min
```

Values come from CCode, not the proxy; missing fields stay out. A reset is shown as the time left (`resets in 3 h 12 min`, with days for longer windows, or `resets now` once the time has come), the key expiry as a UTC date. `not started` means a window has not begun. `used up`, `expired` and `expires in 1 day` / `expires in N days` mark exhausted windows, expired keys and keys expiring within seven days. Failures appear under the key's label, never its secret; partial answers remain visible. Exit code is 0 when at least one of the two endpoints returns a usable successful answer for a key, otherwise 1.

In measurements, two keys of the same CCode account showed identical windows: a second key of that account adds no allowance. Section 3 of CCode's [Acceptable Use Policy](https://ccode.si/acceptable-use) forbids creating several accounts or GitHub accounts to get more free credits or get around limits, and sharing, selling or renting keys or accounts.

Key changes take effect after a restart of the proxy: run `cckit restart` for the background proxy. `cckit setup`, `cckit autostart enable` and `cckit harness add` accept `--port` too, and the autostart entry and the assistant entries store the port you give. Without `--port`, these commands and `cckit connection` use the port saved for the background proxy, or 8467 when there is none, so a custom port survives an update and a later `cckit setup`. `cckit restart` uses the saved background port too. A proxy started with `cckit start --port <port>` in a terminal saves nothing: pass the same `--port` to the other commands.

<details>
<summary>Autostart on Linux, macOS and Windows</summary>

Autostart starts the proxy in the background, without a window, when you log in. When the proxy stops with an error, for example because the network is not up yet at login, the system starts it again after 30 seconds, as often as needed. It recovers by itself once the network is there.

Some errors do not go away until you change something: no key is stored, CCode rejected every stored key, or the port is already in use. In these cases `cckit start` ends with exit code 78 and the system does not start it again, so a rejected key does not keep sending requests to CCode. After you fix the cause, run `cckit restart`. Each system uses its own mechanism:

- **Linux:** a systemd user service named `ccode-kit.service`. Its output goes to the journal: `journalctl --user -u ccode-kit`. The service starts at login.
- **macOS:** a LaunchAgent named `io.github.zepigit.ccode-kit`. Its output goes to `~/Library/Logs/ccode-kit/proxy.log`. A log larger than 1 MiB is started over the next time the proxy starts.
- **Windows:** a scheduled task named `CCode-Kit Proxy` starts a hidden JScript launcher through `wscript.exe` at logon, without administrator rights. The launcher runs Node and controls retries. Output goes to `proxy.log` in the kit's config folder, normally `%USERPROFILE%\.config\ccode-kit` (or under `XDG_CONFIG_HOME`). A log larger than 1 MiB is started over the next time the proxy starts.

The background proxy uses `XDG_CONFIG_HOME` as set during `autostart enable`, or the default directory. Use the same value for later `cckit` commands. After you add or remove a key, run `cckit restart`. `cckit stop` stops only the background proxy and leaves autostart on: it starts again at the next login or reboot, or immediately with `cckit restart`. The aliases `cckit autostart stop` and `cckit autostart restart` work too. A proxy started with `cckit start` in a terminal is stopped with Ctrl-C there; the background commands do not control it. `cckit autostart disable` stops the background proxy and removes what `cckit autostart enable` wrote.

</details>

<details>
<summary>Model catalog, key rotation and errors</summary>

**Model catalog.** At startup the proxy asks CCode for the model catalog with every stored key and keeps the models whose ID ends in `-free`. Each model is served with CCode's own metadata unchanged: context window, maximum output, pricing and capabilities. The model list refreshes automatically: at most once a minute when an unknown model is requested (the request waits for it), and in the background when a list older than an hour is requested. While a stored key still has no catalog, requests for known models (Chat Completions, Messages and token counting) also trigger a background refresh, at most once a minute, unless CCode rejected that key. Rejected keys are retried by the other refresh triggers. Keys that answer get their new catalog; keys that could not be reached keep their previous one, and keys CCode rejects lose theirs. New models appear and removed models disappear this way. Stored key changes still need a restart. Assistant model lists written by `cckit harness add` remain snapshots. A model is only ever sent through a key whose catalog listed it. If no key can read the catalog, the proxy does not start and says why.

**Key rotation.** Every request uses the first stored key that has no cooldown. A key CCode rejects with HTTP 401, for example an expired one, is skipped: the request moves on to the next key, and the next catalog refresh takes that key out until it works again. A successful answer never puts a key on cooldown. For a 429 without an error code (every 429 on the Anthropic route, an uncoded 429 on Chat Completions), the proxy asks CCode for that key’s limits; concurrent checks share one call and reuse its answer for five seconds. A used-up window leads to cooldown and the next key; otherwise, including when the limits query fails, the error is passed on with numeric `Retry-After`. After a usage-limit error, the key is on cooldown until the reset time CCode names in the `x-ccode-limit-*` headers, `GET /v1/limits` or `Retry-After`, and the request moves on to the next key. When a request needs a key on cooldown, the proxy re-checks it with CCode once a minute and ends the cooldown if credits are available: CCode counts the largest possible answer of a running streamed request as used until that request ends. Send `max_tokens` (the assistant entries written by `cckit harness add` do, capped at 32000 output tokens); otherwise one streamed request reserves the whole 5-hour window and parallel requests on that key are refused until it ends. When no key allowed for that model is usable, the proxy returns HTTP 429: `insufficient_quota` on Chat Completions, `rate_limit_error` on Messages. If all those keys are on cooldown, `Retry-After` points to the next reset or re-check (at most a minute); the message names the earliest known reset. Without a known reset, `Retry-After` may be absent. Cooldowns are kept in memory and end when the proxy stops.

**Errors.** Anthropic routes answer with `{"type":"error","error":{"type":"…","message":"…"}}`, without `code`; a 403 can mean temporary model unavailability or missing plan access. Other errors on the Chat Completions route keep their HTTP status and recognized error codes, for example `rate_limit_exceeded` or `concurrency_limit_exceeded`. `model_unavailable` means CCode has temporarily switched the model off: use another model. It does not cause key rotation or a cooldown. The proxy writes its own error message. For every request that fails at CCode or inside the proxy it also writes one line to its output (the terminal, or the background log named under Autostart) with the time, the route, the HTTP status and CCode's own error code and message, never a stored key or the local key. On errors, only a numeric `Retry-After` is forwarded from CCode's headers. Successful replies retain their content type, not CCode's rate-limit headers.

**Streaming and limits.** Successful streamed (`"stream": true`) and plain responses pass through unchanged; errors get the messages described above. Request bodies are limited to 16 MiB. When your client disconnects, the request to CCode is cancelled.

</details>

## Get help

- **`No CCode API keys stored`:** run `cckit setup`, or add a key with `cckit keys add <label>`.
- **`cckit setup needs an interactive terminal`:** run it in a terminal window. Without one, do its steps yourself: `cckit keys add <label> --stdin`, `cckit autostart enable` and `cckit harness add <id>`.
- **`model discovery failed for all N key(s)`:** check the keys. The message names the HTTP status and error code for each failure, never the key.
- **`model_not_found` (Chat Completions) or `not_found_error` (Messages) from the proxy:** the model ID is not in the current catalog. The proxy tries a refresh for unknown models at most once a minute and refreshes a list older than an hour in the background when requested. Check `GET /v1/models` and retry after a minute for newly added models. Run `cckit harness add <id>` to refresh an assistant's snapshot; only stored key changes need a proxy restart.
- **HTTP 429 `insufficient_quota` (Chat Completions) or `rate_limit_error` saying “No upstream key is currently usable” (Messages):** no key allowed for the model is usable. Wait for `Retry-After` when present (at most a minute for cooldowns); `cckit limits` shows whether the window is really used up. While a request is streaming, it can also show the 5-hour window as used up because CCode reserves the largest possible answer until the stream ends.
- **HTTP 401 `invalid_api_key` (Chat Completions) or `authentication_error` saying “Invalid API key” (Messages) from the proxy:** your client sends the wrong local key. Copy it again from `cckit connection`.
- **HTTP 401 `upstream_invalid_api_key` (Chat Completions) or `authentication_error` with an upstream HTTP message (Messages):** CCode rejected every stored key that offers the model; a single rejected key is skipped while another one works. Remove the rejected key and add the current one, then run `cckit restart` if the proxy runs in the background. `cckit limits` shows which key CCode refuses.
- **HTTP 403 `model_unavailable` on Chat Completions:** CCode has temporarily switched the model off. Choose another model; changing keys does not help.
- **HTTP 429 `rate_limit_exceeded` or `concurrency_limit_exceeded` on Chat Completions:** slow requests down or send fewer at once; wait for numeric `Retry-After`. On Messages both use `rate_limit_error`; available credits in `cckit limits` suggest the window is not exhausted.
- **HTTP 403 `permission_error` on Messages:** CCode refused the request. Try another model or check your plan; the response cannot distinguish these causes.
- **`Port N is already in use by another program`:** stop the program using that port, usually a proxy launched with `cckit start` (Ctrl-C in its terminal), then retry. Background startup checks the port by briefly binding it. On the same port it first stops its service; when moving to another port it checks before stopping, so a busy new port leaves the old proxy unchanged. The wizard then skips assistant changes and shows the old connection URLs. A conflict on the same port leaves existing autostart enabled but the background proxy stopped, so run `cckit restart` after freeing the port. A first-time enable writes or registers nothing on a conflict.
- **`Port N could not be used: <system error>`:** choose another port or fix the reported permission or system error, then retry. A failed port move leaves the existing proxy unchanged.
- **`There is no background proxy because autostart is off`:** `cckit stop` and `cckit restart` control only the background proxy. Turn it on with `cckit autostart enable`; stop a proxy launched with `cckit start` using Ctrl-C in its terminal.
- **`Autostart is on, but the proxy is not running.`:** start it with `cckit restart`; if it stays stopped, check the printed log location.
- **`Autostart is not available here`:** the message names the reason. On Linux, autostart needs a systemd user session. Containers and WSL without systemd have none; on WSL, arrange a systemd user session first. On macOS, autostart needs a desktop login session, so run the setup in Terminal on the Mac itself, not over SSH. On Windows, it needs `schtasks.exe` and `wscript.exe`. Until autostart works, start the proxy yourself with `cckit start`.
- **`cckit` is not found after the install:** the folder that holds the command is not on your `PATH`. The installer prints the line that adds it. Open a new terminal after you add it.
- **`running scripts is disabled on this system` in Windows PowerShell:** Your PowerShell policy refuses the `.ps1` wrappers. Type `cckit.cmd` and `npm.cmd` instead (for example `cckit.cmd setup`), run the commands in Command Prompt. The kit does not change the policy itself.
- **`Install Node.js 24 or newer (npm comes with it)` from the installer:** install the current version from [nodejs.org](https://nodejs.org/), open a new terminal and run the installer again.
- **`npm could not install CCode-Kit` from the installer:** check the network and any `CCKIT_REF`; npm must be able to download that branch, tag or commit.
- **`Setup did not finish; run "cckit setup" again.`:** the installation and stored keys remain; fix the reported error and rerun `cckit setup`.
- **`Not changing` for an assistant:** resolve the named file conflict; the kit does not guess about foreign entries or unsafe syntax.
- **`Another cckit process holds the state lock`:** another `cckit` command is writing state, or an interrupted process left the lock behind. Remove the named lock file only when no `cckit` process is running.

## Before you use it

- **The proxy presents itself as the CCode app.** CCode serves the free models only to requests from its own app, which runs on the Bun runtime, so the proxy sends Bun's user-agent. It uses the same endpoints and request format as the app and does not touch usage limits: CCode enforces them; keys of one account share an allowance; a second key does not increase it. CCode treats API use from other tools as a paid-plan feature (its error code is `plan_required`), and its [Acceptable Use Policy](https://ccode.si/acceptable-use), section 3, forbids getting around plan limits, creating several accounts or GitHub accounts for more free credits, and sharing, selling or renting keys or accounts. Section 5 lists key revocation and account closure as possible consequences. Using Free-plan keys through this proxy is your decision and your risk.
- **Keys are stored in plain text** in `~/.config/ccode-kit/state.json` (or `$XDG_CONFIG_HOME/ccode-kit/state.json`). On macOS/Linux, the kit sets directory mode 700 and file mode 600. On Windows the folder is `%USERPROFILE%\.config\ccode-kit`, the kit does not set custom Windows access-control lists. Check who can access that folder. The local proxy key is in the same file. Never share it.
- **The local proxy key is also written in plain text** into the configuration file of every assistant you add (Step 5). Treat those files like `state.json`.
- **The proxy listens on 127.0.0.1 only** and refuses every request without the local key. It does not read the CCode app's stored credentials. It installs a background service or changes an assistant's configuration only when you choose that in `cckit setup` or run `cckit autostart enable` or `cckit harness add` yourself.

## Update or remove the kit

**Update:** stop the background proxy with `cckit stop`, or press Ctrl-C in a foreground proxy's terminal. Then run the install command from Step 2 again. Your keys and the local proxy key are kept. The installer starts the setup again: choose `Continue` at the key prompt. The setup restarts the background proxy and refreshes the assistant entries the kit wrote earlier. If you installed with npm, run `npm install -g github:ZepiGit/CCode-Kit` and then `cckit setup` instead.

**Remove:** stop any foreground proxy with Ctrl-C first. Then undo what setup added while its commands are still installed. Repeat `cckit harness remove` for each assistant you added.

macOS and Linux:

```sh
cckit autostart disable
cckit harness remove opencode
npm uninstall -g ccode-kit
rm -r "${XDG_CONFIG_HOME:-$HOME/.config}/ccode-kit"
```

Windows PowerShell, with the `.cmd` commands so that they work under the default execution policy:

```powershell
cckit.cmd autostart disable
cckit.cmd harness remove opencode
npm.cmd uninstall -g ccode-kit
Remove-Item -Recurse "$env:USERPROFILE\.config\ccode-kit"
```

The last command of each block deletes your stored keys and the local proxy key. On Windows the folder is `%USERPROFILE%\.config\ccode-kit` unless you set `XDG_CONFIG_HOME`; then delete `ccode-kit` inside that folder instead.

For an npm update under `~/.local`, use `npm install -g --prefix ~/.local github:ZepiGit/CCode-Kit`; remove an `npm link` installation with `npm unlink -g ccode-kit`. If the installer put the kit into `~/.local`, run `npm uninstall -g --prefix ~/.local ccode-kit` instead of the plain `npm uninstall`. On macOS, also delete the log folder `~/Library/Logs/ccode-kit` if it is still there.

## More information

[Report a problem](https://github.com/ZepiGit/CCode-Kit/issues) · [MIT license](LICENSE) · [CCode Acceptable Use Policy](https://ccode.si/acceptable-use) · [ZCode Agent Kit](https://github.com/ZepiGit/ZCode-Agent-Kit), the same idea for ZCode
