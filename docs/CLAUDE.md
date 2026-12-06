# Using Venice.ai Web Models with Claude Code & Claude Desktop

This repository extends `opencode-venice-web` with a native Anthropic Messages API adapter (`POST /v1/messages`, `POST /v1/messages/count_tokens`, and Anthropic-filtered `GET /v1/models`) so you can run **Claude Code CLI** and **Claude Desktop (Third-Party Inference / Gateway)** against your Venice.ai web subscription without touching your main Claude account.

## 1. Start the proxy

```sh
node src/login.mjs
node src/proxy.mjs   # listens on http://127.0.0.1:3456
```

## 2. Isolated Claude Code CLI (`claude-venice`)

```sh
chmod +x packaging/claude-venice
cp packaging/claude-venice ~/.local/bin/claude-venice
claude-venice
# or pick any Venice model explicitly:
claude-venice --model deepseek-v4-1-flash
claude-venice --model z-ai-glm-5-3-flash
```

All built-in `claude-*` model names map to the default free model (`deepseek-v4-1-flash`) unless `VENICE_WEB_ANTHROPIC_ALLOW_CREDIT=1` or `credit:<model>` is passed, so credits are never spent unintentionally.

## 3. Isolated Claude Desktop GUI (`claude-desktop-venice`, macOS)

```sh
chmod +x packaging/claude-desktop-venice
cp packaging/claude-desktop-venice ~/.local/bin/claude-desktop-venice
claude-desktop-venice
```

In the isolated Claude Desktop window:
1. **Help → Troubleshooting → Enable Developer Mode**
2. **Developer → Configure Third-Party Inference…**
3. Select **Gateway**:
   - **Gateway Base URL:** `http://127.0.0.1:3456`
   - **Credential Kind:** `Static API key`
   - **Auth Scheme:** `bearer` (or `x-api-key`)
   - **Gateway API Key:** `venice-web-local`
4. **Test Connection → Apply Changes → Save & Restart** (then launch again with `claude-desktop-venice`).
