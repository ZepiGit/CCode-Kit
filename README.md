# CCode-Kit
**English (original)** · [Deutsch](README.de.md)

Use the free CCode models in the coding assistant of your choice through a local proxy.

The kit starts a small proxy on your machine. Your assistant talks to that proxy with a local API key, and the proxy forwards each request to CCode with one of your own CCode API keys. You keep your assistant and spend your existing CCode allowance. The proxy speaks the OpenAI Chat Completions format, so any client that accepts a base URL, an API key and a model ID can use it.

## Step 1 — Check what you need

- One or more CCode API keys of your own.
- [Node.js 24 or newer](https://nodejs.org/). Check with `node --version`.
- A coding assistant or client that speaks OpenAI Chat Completions (`POST /v1/chat/completions`).

The kit has no npm dependencies. It was built and tested on Linux.

## Step 2 — Install the kit

```sh
npm install -g github:ZepiGit/CCode-Kit
```

This installs two commands that do the same thing: `cckit` and its alias `ccode-kit`.

<details>
<summary>Install from a clone instead</summary>

```sh
git clone https://github.com/ZepiGit/CCode-Kit.git
cd CCode-Kit
npm install -g .
```

`npm link` works too. Run `npm test` in the clone to run the test suite.

</details>

## Step 3 — Add your keys and start the proxy

Add a key under a label of your choice. The key is read from a hidden prompt:

```sh
cckit keys add main
```

Repeat with other labels for more keys. To read a key from a pipe instead, use `--stdin`:

```sh
printf '%s\n' "$CCODE_API_KEY" | cckit keys add second --stdin
```

Start the proxy. It runs in the foreground until you press Ctrl-C:

```sh
cckit start
```

```text
CCode-Kit proxy is running.
Chat Completions base URL: http://127.0.0.1:8467/v1
Run "cckit connection --port 8467" to print the base URL and local API key.
Model discovery runs at startup; stored key changes need a restart.
```

In a second terminal, print the connection details:

```sh
cckit connection
```

```text
Chat Completions base URL: http://127.0.0.1:8467/v1
Local API key: cckit_<your local proxy key>
```

## Step 4 — Send a first request

```sh
curl -sS http://127.0.0.1:8467/v1/chat/completions \
  -H "Authorization: Bearer cckit_<your local proxy key>" \
  -H "content-type: application/json" \
  -d '{"model":"glm-5.3-flash-free","messages":[{"role":"user","content":"Reply with ok"}]}'
```

A reply of `ok` shows that your key, the proxy and CCode work together. `GET /v1/models` lists the models you can use.

## Step 5 — Use it in your assistant

Enter three values in your assistant's settings for a custom OpenAI-compatible provider:

| Setting | Value |
| --- | --- |
| Base URL | `http://127.0.0.1:8467/v1` |
| API key | the local key from `cckit connection` |
| Model | one of the IDs from `GET /v1/models` |

On 2026-11-30 CCode offered these seven free models: `glm-5.3-free`, `glm-5.4-free`, `glm-5.3-flash-free`, `kimi-k3.1-pro-free`, `deepseek-v4.1-flash-free`, `qwen-4-max-free` and `qwen-3.8-max-free`. The list changes; the proxy always serves what CCode offers at startup.

The proxy offers Chat Completions only. Assistants that require the Anthropic Messages API or the OpenAI Responses API cannot use it directly.

## The proxy

```sh
cckit start                  # start on 127.0.0.1:8467
cckit start --port 9000      # start on another port
cckit connection             # print base URL and local key
cckit keys list              # list key labels, never the keys
cckit keys remove <label>    # remove a key
```

Key changes take effect after a restart of the proxy.

<details>
<summary>Model catalog, key rotation and errors</summary>

**Model catalog.** At startup the proxy asks CCode for the model catalog with every stored key and keeps the models whose ID ends in `-free`. Each model is served with CCode's own metadata unchanged: context window, maximum output, pricing and capabilities. New models appear at the next start and models CCode no longer offers disappear. A model is only ever sent through a key whose catalog listed it. If no key can read the catalog, the proxy does not start and says why.

**Key rotation.** Every request uses the first stored key that has no cooldown. When CCode reports that a key's usage limit is reached, the key gets a cooldown until the reset time CCode gives for it, from the `x-ccode-limit-*` response headers or from `GET /v1/limits`, and the request moves on to the next key. A successful response that shows a used-up window puts the key on cooldown as well. When every key is cooling down, the proxy answers HTTP 429 `insufficient_quota` with a `Retry-After` header that points to the earliest reset. Cooldowns are kept in memory and end when the proxy stops.

**Errors.** Other errors from CCode are passed on with their HTTP status and their error code, for example `rate_limit_exceeded` or `concurrency_limit_exceeded`. The proxy writes its own error message. Of CCode's headers only a numeric `Retry-After` is passed on.

**Streaming and limits.** Streamed (`"stream": true`) and plain responses are passed through unchanged. Request bodies are limited to 16 MiB. When your client disconnects, the request to CCode is cancelled.

</details>

## Get help

- **`No CCode API keys stored`:** add one with `cckit keys add <label>`.
- **`model discovery failed for all N key(s)`:** check the keys. The message names the HTTP status and error code for each failure, never the key.
- **`model_not_found` from the proxy:** the model ID is not in the current catalog. Check `GET /v1/models`, and restart the proxy if CCode added models since it started.
- **HTTP 429 `insufficient_quota`:** every key is cooling down. Wait for the time in `Retry-After` or add another key.
- **HTTP 401 `invalid_api_key` from the proxy:** your client sends the wrong local key. Copy it again from `cckit connection`.
- **HTTP 401 `upstream_invalid_api_key`:** CCode rejected one of your stored keys. Remove it and add the current one.
- **`Another cckit process holds the state lock`:** another `cckit keys` command is running. If none is, remove the lock file named in the message.

## Before you use it

- **The proxy presents itself as the CCode app.** CCode serves the free models only to requests from its own app, which runs on the Bun runtime, so the proxy sends Bun's user-agent. It uses the same endpoints and request format as the app and does not touch usage limits: CCode enforces them per key. CCode treats API use from other tools as a paid-plan feature (its error code is `plan_required`), and its [Acceptable Use Policy](https://ccode.si/acceptable-use), section 3, forbids getting around plan limits. Section 5 lists key revocation and account closure as possible consequences. Using Free-plan keys through this proxy is your decision and your risk.
- **Keys are stored in plain text** in `~/.config/ccode-kit/state.json` (or `$XDG_CONFIG_HOME/ccode-kit/state.json`), readable by your user only. The local proxy key is in the same file. Never share it.
- **The proxy listens on 127.0.0.1 only** and refuses every request without the local key. It does not read the CCode app's stored credentials, install a service or change your assistant's configuration.

## Update or remove the kit

**Update:** stop the proxy and run the install command again:

```sh
npm install -g github:ZepiGit/CCode-Kit
```

Your keys and the local proxy key are kept.

**Remove:** stop the proxy, then run:

```sh
npm uninstall -g ccode-kit
rm -r ~/.config/ccode-kit
```

The second command deletes your stored keys and the local proxy key.

## More information

[Report a problem](https://github.com/ZepiGit/CCode-Kit/issues) · [CCode Acceptable Use Policy](https://ccode.si/acceptable-use) · [ZCode Agent Kit](https://github.com/ZepiGit/ZCode-Agent-Kit), the same idea for ZCode
