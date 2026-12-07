# claude-venice-web

**Use your [venice.ai](https://venice.ai) *web* subscription from Claude Code CLI and Claude Desktop (Cowork & Code) without touching your main Claude account or spending API credits.**

Venice's API is metered, while the **venice.ai web app** gives Pro+ subscribers unlimited text inference across 25+ free web models (plus optional access to 90+ credit models). `claude-venice-web` runs a tiny local proxy on `127.0.0.1:3456` using your browser's Clerk `__client` cookie and exposes a full **Anthropic Messages API** (`/v1/messages`, `/v1/messages/count_tokens`, Anthropic `/v1/models`) alongside OpenAI-compatible chat and image endpoints.

```
Claude Code / Claude Desktop ──HTTP──> 127.0.0.1:3456 ──HTTPS + session cookie──> outerface.venice.ai
            │                           (this proxy)                                       │
            └── tools + thinking ────── /v1/messages ──────────────────────────────────────┘
                                 venice.ai web models (free + optional credit)
```

> Built on top of [CanArslanDev/opencode-venice-web](https://github.com/CanArslanDev/opencode-venice-web) with a native Anthropic Messages API adapter, Claude Desktop Gateway compatibility, isolated launchers, Effort/Reasoning controls, and large-context hybrid routing.

---

## Highlights

- **100% isolated from your real Claude account**: The included `claude-venice` (CLI) and `claude-desktop-venice` (macOS GUI) launchers use separate state/profile directories (`~/.claude-venice` and `~/.claude-desktop-venice`) and never touch `~/.claude`, `~/.claude.json`, Keychain credentials, or `~/Library/Application Support/Claude`.
- **Works in Claude Code CLI and Claude Desktop (Cowork + Code)**: Tool calls (`Write`, `Edit`, `Read`, `Bash`, `mcp__workspace__bash`, and 100+ MCP tools) are emulated cleanly through a structured JSON envelope with schema validation and repair.
- **Native Effort / Reasoning controls in Claude Desktop**: Reasoning-capable Venice models expose Claude Desktop's **Effort** selector (`Low` / `Medium` / `High` / `Extra` / `Max`), mapped directly to Venice's `reasoningMode`:
  - `Low` → `disabled` (fastest)
  - `Medium` → `adaptive`
  - `High` / `Extra` / `Max` → `enabled`
- **Smart hybrid routing (`<= 135 KB` plain chat, `> 135 KB` full-context ad-hoc)**:
  - Requests up to 135 KB go through `/api/inference/chat` (`includeVeniceSystemPrompt: false`, live thinking stream, real model routing for all 122 models, zero Venice server-side `Tool not found` loops).
  - Very long sessions (`> 135 KB`) on 524K–1M ad-hoc-native models (`deepseek-v4-1-flash`, `z-ai-glm-5-3-flash`, `deepseek-v4-1-flash-uncensored`) seamlessly switch to `/api/inference/chat/agents/ad-hoc` with the full conversation history preserved and zero context loss.
- **Credit-safe by default**: Built-in `claude-*` names (including Claude Desktop's background title/helper calls) automatically map to the default free model (`deepseek-v4-1-flash`) unless you explicitly select a `(credit)` model from the picker or opt in via `VENICE_WEB_ANTHROPIC_ALLOW_CREDIT=1` / `credit:<model>`.
- **All 122 active Venice web text models + free image generation/editing**: Free models listed first as `(free)`, paid credit models after as `(credit)`.
- **Zero runtime dependencies**: Node 22+ and system `curl`.

---

## Quick start

### 1. Clone, sign in, and start the proxy

```sh
git clone https://github.com/hamedafra/claude-venice-web.git
cd claude-venice-web
node src/login.mjs        # reads the venice.ai __client cookie from Brave/Chrome/Edge/Chromium
node src/sync.mjs         # writes per-model autoCompactWindow limits to ~/.claude-venice/config/settings.json
node src/proxy.mjs        # listens on http://127.0.0.1:3456
```

Verify it is running:

```sh
curl -s http://127.0.0.1:3456/health
```

### 2. Isolated Claude Code CLI (`claude-venice`)

Install the isolated launcher so your main `claude` CLI login and config are never touched:

```sh
mkdir -p ~/.local/bin
cp packaging/claude-venice ~/.local/bin/claude-venice
chmod +x ~/.local/bin/claude-venice
```

Run it:

```sh
claude-venice
# or pick a specific Venice model:
claude-venice --model deepseek-v4-1-flash
claude-venice --model z-ai-glm-5-3-flash
claude-venice --model qwen-3-8-27b
```

### 3. Isolated Claude Desktop GUI (`claude-desktop-venice`, macOS)

Install the isolated launcher (runs side-by-side with your main Claude Desktop without killing or modifying it):

```sh
cp packaging/claude-desktop-venice ~/.local/bin/claude-desktop-venice
chmod +x ~/.local/bin/claude-desktop-venice
claude-desktop-venice
```

One-time setup inside the isolated Claude Desktop window:

1. **Help → Troubleshooting → Enable Developer Mode**
2. **Developer → Configure Third-Party Inference…**
3. Choose **Gateway**:
   - **Gateway Base URL:** `http://127.0.0.1:3456`
   - **Credential Kind:** `Static API key`
   - **Auth Scheme:** `bearer` (or `x-api-key`)
   - **Gateway API Key:** `venice-web-local`
4. Click **Test Connection → Apply Changes → Save & Restart**, then launch again via `claude-desktop-venice`.

> Tip: In the model dropdown, scroll to the bottom to adjust **Effort** (`Low` / `Medium` / `High` / `Extra` / `Max`).

---

## Recommended free models

| Model | ID | Context | Best for |
| --- | --- | --- | --- |
| **DeepSeek V4.1 Flash (1017) (free)** *(default)* | `deepseek-v4-1-flash` | 1M | General coding, Cowork & Code, very long sessions |
| **GLM 5.3 Flash (free)** | `z-ai-glm-5-3-flash` | 1M | Fast agentic tool loops & long sessions |
| **DeepSeek V4.1 Flash Uncensored (free)** | `deepseek-v4-1-flash-uncensored` | 524K | Uncensored long-context work |
| **Qwen 3.8 27B (free)** | `qwen-3-8-27b` | 262K | Strong reasoning under 135 KB |
| **GLM 5.2 (free)** | `zai-org-glm-5.2` | 1M | Strong reasoning under 135 KB |

All 25 free models (sorted strongest-first) and 97 `(credit)` models are listed in [`src/lib/models.mjs`](src/lib/models.mjs).

### Updating models when Venice adds new ones

Fetch the latest live catalogue directly from Venice (free models sorted strongest-first, then credit models) and update your isolated Claude settings in one step:

```sh
node src/update-models.mjs && node src/sync.mjs
# preview changes without writing:
node src/update-models.mjs --dry-run
```

Then restart `node src/proxy.mjs` (and in Claude Desktop, click **Open → Save** on the Gateway banner or reopen `claude-desktop-venice`).

### Optional: Add local LAN models (Basalt / llama.cpp) alongside Venice

Create `~/.claude-venice/local-upstreams.json` (kept outside git) to expose any local Anthropic/OpenAI-compatible server right at the top of your Claude Desktop & `claude-venice` model picker with native `/v1/messages` pass-through (zero emulation, native tools & thinking):

```json
[
  {
    "id": "pc-local",
    "label": "PC Local",
    "baseUrl": "http://192.168.1.50:8080",
    "apiKey": "none",
    "context": 524288,
    "reasoning": true
  }
]
```

Loaded models are discovered automatically from `<baseUrl>/v1/models` (offline servers are skipped silently within 1.5 s). Run `node src/sync.mjs` to sync their `autoCompactWindow` too.

---

## Endpoints

| Route | Purpose |
| --- | --- |
| `GET /health` | Liveness + signed-in Venice account |
| `GET /v1/models` | Anthropic-compatible model list (for Claude clients) or OpenAI list |
| `POST /v1/messages` | Anthropic Messages API (streaming SSE + non-streaming, tools, thinking, images) |
| `POST /v1/messages/count_tokens` | Token estimate for Anthropic clients |
| `POST /v1/chat/completions` | OpenAI-compatible chat completions (streaming + non-streaming) |
| `POST /v1/images/generations` | Free Venice web image generation (`z-image-turbo`, `chroma`, `wai-illu`) |
| `POST /v1/images/edits` | Free Venice web image editing (`firered-image-edit`, `qwen-edit-uncensored`) |
| `POST /reload` | Refresh cached Clerk token & attestation after re-login |

---

## Configuration

All environment variables are optional:

| Variable | Default | Purpose |
| --- | --- | --- |
| `VENICE_WEB_PORT` | `3456` | Local proxy port |
| `VENICE_WEB_HOST` | `127.0.0.1` | Bind address |
| `VENICE_WEB_CONFIG_DIR` | `~/.config/opencode/venice-web` | Directory holding `session.json` |
| `VENICE_WEB_SESSION` | `<config dir>/session.json` | Custom session file path |
| `VENICE_WEB_ANTHROPIC_MODEL` | `deepseek-v4-1-flash` | Free Venice model mapped to built-in `claude-*` names |
| `VENICE_WEB_ANTHROPIC_SMALL_MODEL` | `deepseek-v4-1-flash` | Free Venice model mapped to `claude-haiku-*` |
| `VENICE_WEB_ANTHROPIC_ALLOW_CREDIT` | `0` | Set to `1` to allow built-in `claude-*` IDs to hit paid credit models |
| `VENICE_WEB_ADHOC_NO_REASONING` | `0` | Set to `1` to force reasoning off on `agents/ad-hoc` tool turns |
| `VENICE_WEB_DEBUG` | `0` | Verbose upstream/retry debug logging |

---

## Tests & diagnostics

```sh
npm test                 # unit + live smoke tests
node src/doctor.mjs      # check Node, session cookie, and proxy health
node test/smoke.mjs      # end-to-end test against running proxy
```

See [docs/CLAUDE.md](docs/CLAUDE.md) for quick Claude setup notes and [docs/PROTOCOL.md](docs/PROTOCOL.md) for Venice web protocol details.

---

## License

MIT
