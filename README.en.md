<p align="center">
  <strong>English</strong> · <a href="./README.md">简体中文</a> · <a href="./README.ja.md">日本語</a> · <a href="./README.ko.md">한국어</a> · <a href="./README.es.md">Español</a> · <a href="./README.pt-BR.md">Português</a> · <a href="./README.ru.md">Русский</a>
</p>

<p align="center">
  <a href="https://chromewebstore.google.com/detail/browsa/kghjmmajnpbkljankbbjbmnhfdocaeho"><img src="https://img.shields.io/badge/Chrome%20Web%20Store-install-4285F4?style=flat-square&logo=googlechrome&logoColor=white" alt="Install from the Chrome Web Store" /></a>&nbsp;
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-14171f?style=flat-square" alt="MIT License" /></a>&nbsp;
  <a href="#install"><img src="https://img.shields.io/badge/Chrome%20%7C%20Edge-116%2B-c2410c?style=flat-square" alt="Chrome / Edge 116+" /></a>&nbsp;
  <a href="https://github.com/xiaohuzai/browsa/pulls"><img src="https://img.shields.io/badge/PRs-welcome-926c0d?style=flat-square" alt="PRs welcome" /></a>&nbsp;
  <a href="https://github.com/xiaohuzai/browsa/discussions"><img src="https://img.shields.io/badge/Discussions-Community-8250df?style=flat-square&logo=github" alt="GitHub Discussions" /></a>
</p>

<p align="center">
  <a href="https://xiaohuzai.github.io/browsa/en/"><strong>Website</strong></a> · <a href="https://xiaohuzai.github.io/browsa/en/guide/quickstart.html"><strong>Quick start</strong></a> · <a href="#install"><strong>Install</strong></a> · <a href="https://github.com/xiaohuzai/browsa/issues"><strong>Issues</strong></a>
</p>

---

# browsa

**Stay on the page. Ask beside it.**

browsa is a Chrome / Edge side-panel extension. Bring an article, video, or PDF into a conversation with **your own AI** — without copying text or leaving the page. Connect **Codex / Claude Code / pi / Gemini CLI / dsh / ZCode** through Agent Bridge, use **opencode / Hermes / OpenSquilla**, or configure a model API such as OpenAI, Anthropic, or Ollama.

**Free, MIT-licensed extension.** Bring your own model or agent. API keys are stored locally and used to authenticate with the services you configure.

<p align="center">
  <img src="docs/assets/readme/demo-v16-en.gif" alt="browsa opens beside a Transformer article, renders the attention equation and diagrams, jumps to podcast key points, then copies notes, downloads images and continues the same session in an Agent demo." width="720" />
</p>
<p align="center">
  <a href="https://www.youtube.com/watch?v=YOZ5cs0W1og"><strong>▶ Full video · 68 seconds</strong></a> · <a href="https://xiaohuzai.github.io/browsa/en/#demo"><strong>▶ Stay on the page. Ask beside it.</strong></a> · <a href="docs/assets/promo/browsa-promo-v7-en.mp4">Download MP4</a> — The full workflow in 68 seconds: attach an article → formulas / flowcharts / charts → timeline verification → session management → session-ID handoff to your Agent. Math and diagrams come from real model replies; demo data, playback edited.</p>

## Highlights

### 1. Connect the agent you already use

Connect your existing local agents through Agent Bridge, using their configured sign-in and tools. browsa feeds them web content, streams tool progress, and displays the approval requests they send. Available tools and permissions depend on the agent's configuration.

| Agent | How to connect | Sign-in |
|---|---|---|
| **Codex** (OpenAI) | [agent-bridge](https://github.com/xiaohuzai/agent-bridge) local daemon | Existing CLI authentication |
| **Claude Code** (Anthropic) | agent-bridge local daemon | Existing CLI authentication |
| **pi** (earendil-works) | agent-bridge local daemon | Whatever model you configure pi with |
| **Gemini CLI** (Google) | agent-bridge local daemon | Existing CLI authentication |
| **dsh** (DeepSeek) | agent-bridge local daemon | DeepSeek API key |
| **ZCode** | agent-bridge local daemon (headless CLI) | The login and model your ZCode desktop app / CLI already has |
| opencode | official headless server, direct | whatever model you configure it with |
| Hermes | self-hosted, `/v1/runs` protocol | self-hosted |
| OpenSquilla | self-hosted gateway, WebSocket (`/ws`) | whatever models the gateway routes to |

One browsa card connects to several agents at once; the sidebar dropdown switches between them.

### 2. Reads the whole web — videos included

- **Videos & podcasts**: subtitles or auto-transcription (ASR) → notes with **clickable `[mm:ss]` timestamps**; click one to jump straight back to the moment. Subtitle-less videos can be read visually too; Xiaoyuzhou podcast episodes transcribe with one attach. Long transcriptions keep running in the background — closing the sidebar does not cancel them, and re-attaching resumes/reuses the job
- **PDFs / papers**: parsed entirely in-browser — tables, multi-column layout, and headings reconstructed; figure regions cropped out and sent to vision models; the attachment label flags truncated text, incomplete page mapping and some uncertain tables; scans (including CCITT and JPEG 2000 pages) are auto-converted to page images (first ≤12 pages) for vision models to read directly, with repeating headers/footers/page numbers kept out of the context
- **Office documents**: direct links to `.docx` / `.pptx` / `.xlsx` / `.epub` / `.odt` / `.rtf`… are converted to Markdown fully on-device (docling compiled to WASM) — tables, headings and lists survive
- **Articles & complex pages**: clean article text; feed-style pages read the page's own data directly (YouTube, Bilibili, 小红书…)

Full list under "What browsa reads" below.

## Architecture

```mermaid
flowchart LR
    P["Current tab<br/>articles · videos · PDFs · complex pages"]
    B["browsa side panel<br/>read · chat · approvals"]
    subgraph Y["Your backends — cloud, local, or self-hosted"]
        A1["Codex · Claude Code · pi · Gemini CLI · dsh · ZCode<br/>via agent-bridge · existing local sign-ins"]
        A2["opencode · Hermes · OpenSquilla<br/>local servers, direct"]
        A3["Any LLM API<br/>OpenAI · Anthropic · Ollama…"]
    end
    P -->|"📎 attach: text / subtitles / tables / figures"| B
    B -->|"page content + your question"| Y
    Y -->|"streamed reply · tool progress · approvals"| B
```

A developer-level tour of the codebase — message flow, the rendering pipeline, storage model, providers and agents, ASR, and the security model — lives in the [project wiki](https://github.com/xiaohuzai/browsa/wiki) (7 languages).

## Install

Choose one installation method:

**Chrome Web Store — recommended, automatic updates.** [Add browsa to Chrome](https://chromewebstore.google.com/detail/browsa/kghjmmajnpbkljankbbjbmnhfdocaeho). Store review may lag behind GitHub releases.

**GitHub — manual installation and updates.**

1. Download and extract the extension ZIP from [Releases](https://github.com/xiaohuzai/browsa/releases). To work on the code, clone or download this repository instead.
2. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
3. Click **Load unpacked** → select the extracted folder containing `manifest.json`, not the ZIP or its parent folder. Its name depends on how you downloaded it.

**Then, either way:**

1. Open an article and click the extension toolbar icon, or press `Ctrl+Shift+H` (`Command+Shift+H` on macOS).
2. Open **⚙ Settings**, configure an LLM or Agent provider, and click **Ping** to verify the connection.
3. Select the model or agent in the side-panel dropdown, click **📎** to attach the page, and ask your first question.

See the [quick-start guide](https://xiaohuzai.github.io/browsa/en/guide/quickstart.html) for the full walkthrough. Advanced settings can keep their defaults while you get connected.

<details>
<summary><b>Build & package</b></summary>

```bash
npm install          # first time only
npm test             # run the test suite
npm run package      # → browsa-v<version>.zip
```

`npm version patch|minor` bumps the version in both `package.json` and `manifest.json` automatically.

On memory-constrained machines, run tests serially: `node --test --test-concurrency=1 test/*.test.mjs`.

</details>

## Connect a provider

Open ⚙ Settings, fill in the address, hit **Ping** — connectivity is verified and capabilities auto-detected; the first provider you verify becomes active. Two kinds of backends:

- **Agent providers** — full agent backends with server-side tool execution (bash, file ops, web search…). The AI can actually *do* things.
- **LLM providers** — plain chat endpoints for conversation. Model ID required.

Conversations with agents live on the agent side:

- sessions are named automatically ("browsa:" + your first message) — pick them up by name in the agent's own interface; the session ID is shown, and copyable, at the top of the session drawer
- saved browsa conversations retain their Agent thread IDs per provider and bridge address; restoring a conversation restores those IDs too
- older snapshots without recorded IDs start a fresh Agent thread with their text history on the first message

<details>
<summary><b>🔧 Agent Bridge</b> — bridge local agents (<b>Codex</b>, <b>Claude Code</b>, <b>pi</b>, <b>Gemini CLI</b>, <b>dsh</b>, <b>ZCode</b>…)</summary>

[agent-bridge](https://github.com/xiaohuzai/agent-bridge) is a standalone local daemon that adapts local agents (codex, claude, pi, gemini, dsh, zcode) to one local HTTP protocol. It uses the agent's configured authentication:

```bash
npm i -g @xiaohuzai/agent-bridge                  # published on npm (Node 18+)
cp "$(npm root -g)/@xiaohuzai/agent-bridge/agents.example.json" agents.json
agent-bridge serve                                # one bridge per entry; ports live in agents.json
```

Open ⚙ Settings, select the **Agent Bridge** card, click **＋ Add agent** and fill in bridge addresses one per row — one agent per address, with an optional alias (leave it empty and Ping discovers the agent's name) and that bridge's own API key (keys can differ per bridge).

- the sidebar dropdown lists them as "Agent Bridge · codex"; each agent has its own session thread and ping status (⟳ on the row pings just that agent)
- approval cards for dangerous actions appear right in the panel (an optional sound plays when an approval arrives; toggle in Settings)
- screenshots, pasted images, and PDF figures ride along with your message — ≤18 per turn, needs agent-bridge ≥0.8.0 (older bridges degrade to the first 8 with a note in the message)
- multi-turn context lives in the agent itself; pre-tool-call narration (codex announcing a skill) folds into the step history, not the reply. When the bridge supplies call IDs, steps are correlated within each request so parallel calls and IDs reused by separate requests remain distinct; legacy events without IDs remain supported

**ZCode** rides the official CLI's headless mode (needs agent-bridge ≥0.12.0) and reuses the login and model your ZCode desktop app / CLI already has — the bridge auto-finds the CLI bundled with the desktop app, or use the `zcode` on PATH. Three things differ from the other agents:

- **no approval cards**: nobody can answer a confirmation in a headless turn, so the entry's `"mode"` is the only permission gate. The default `edit` auto-applies changes; `plan` is read-only Q&A; `guarded` behaves like yolo and stops only before dangerous commands such as `rm -rf`, `git reset --hard`, or a force push (with no one to approve, headless refuses that command); `build` waits for an approval and stalls — don't use it headless
- **the model is decided by ZCode's own provider ordering** (first provider in `providerOrder`, then the first model in its `modelOrder`) — the bridge never passes a model and cannot; an account-plan provider is never auto-selected, so either add a custom provider or pick the model in the desktop app / CLI and continue that session by ID
- **images degrade to a note**: the CLI only attaches local files (`--attach`) and the bridge never writes your images to disk — screenshots and PDF figures still ride along as a text notice instead of pixels


</details>

<details>
<summary><b>🔧 OpenCode Agent</b> — connect the <code>opencode</code> CLI agent</summary>

[opencode](https://opencode.ai) ships a first-party headless server — browsa connects to it directly (sessions, streaming, tool progress, and approval prompts for dangerous actions like shell commands). Browsa can connect to **any** `opencode serve` address — but bare `opencode serve` picks a random port that changes on every restart, so the set-and-forget move is to pin one:

```bash
opencode serve --port 4096
```

Open ⚙ Settings, select the **OpenCode Agent** provider, fill Base URL `http://127.0.0.1:4096` (the placeholder suggests it), **Ping**, done. Multi-turn context lives in the opencode session; browsa just sends your turns. When opencode asks to run a dangerous command, the approval card appears right in the panel. Works from any directory — start the server in the project you want it to work on.

</details>

<details>
<summary><b>🤖 Hermes Agent</b> — self-hosted agent with built-in tools</summary>

Hermes is a self-hosted AI agent with built-in tools (web search, terminal, file ops, memory, skills). browsa uses its `/v1/runs` API — richer than plain chat completions (tool progress, approval/clarification prompts for dangerous actions) — with a stable `X-Hermes-Session-Id` per conversation so Hermes can maintain session continuity server-side. Falls back to plain `/v1/chat/completions` automatically if a Hermes deployment doesn't advertise `/v1/runs` support.

**1. Install Hermes**

```bash
pip install hermes-agent   # or follow the official install guide
```

**2. Enable the API server** — add to `~/.hermes/.env`:

```bash
API_SERVER_ENABLED=true
API_SERVER_KEY=your-secret-key
```

**3. Start Hermes**

```bash
hermes gateway
# → [API Server] API server listening on http://127.0.0.1:8642
```

**4. Configure browsa** — open ⚙ Settings, select the **Hermes Agent** provider. It only needs a Base URL and API key — its own `/v1/runs` protocol is used automatically (no API-type dropdown).

| Field | Value |
|---|---|
| Base URL | `http://<server-ip>:8642` |
| API Key | value of `API_SERVER_KEY` |

**5. Ping** to verify. `/v1/runs` support is auto-detected and enabled automatically.

</details>

<details>
<summary><b>🦑 OpenSquilla Agent</b> — local agent over gateway WebSocket (desktop app or CLI)</summary>

[OpenSquilla](https://github.com/opensquilla/opensquilla) is a local agent (gateway + Web UI + desktop app) with a token-efficient microkernel design, model routing, and skills. browsa talks to its **gateway WebSocket** (`/ws`) — the same channel its own Web UI uses — so you get the full agent experience: server-side session memory, streaming deltas, thinking output, and server-side cancellation. Conversations show up in the app's sidebar under a `browsa：…` name, so you can open the desktop app later and pick any of them up right where the panel left off.

Run the gateway **either** as the desktop app **or** from the command line — browsa connects to both the same way. The tracks differ in exactly one thing: which config file the gateway reads (step 2 in each track). Editing the wrong file is the most common reason the connection silently fails.

**Way A — Desktop app (no terminal)**

1. **Install & launch** the OpenSquilla desktop app, v0.5.5 or newer (older builds bundle a gateway whose origin guard doesn't accept extensions). The app starts its own gateway automatically — open the app's settings and note the **gateway URL** it shows (typically `http://127.0.0.1:18791`; it takes the first free port in 18791–18830).
2. **Let the extension in** — the desktop app does **not** read `~/.opensquilla/config.toml`; it reads a config in its own app-data directory. The most accurate source is the app itself: **Settings → Advanced → Config file** shows the exact path (with a copy button). Common defaults: macOS official package `~/Library/Application Support/OpenSquilla/opensquilla/config.toml`; self-built package `~/Library/Application Support/@opensquilla/desktop-electron/opensquilla/config.toml` (the two data directories are fully separate). The path contains spaces — escape them in a terminal (wrap the whole path in quotes, or backslash-escape each space), or the shell splits it at the space and you edit the wrong file:

```bash
open -e "<paste the path copied from Settings → Advanced → Config file>"   # opens in macOS TextEdit
```

Add:

```toml
[cors]
# The value below covers the Chrome Web Store build. A sideloaded build
# (zip / repo folder) has a DIFFERENT extension ID — see the fine print below.
allowed_origins = ["chrome-extension://kghjmmajnpbkljankbbjbmnhfdocaeho"]
```

3. **Fully quit and reopen the app** (closing the window is not enough) — the gateway reads this config once at startup. Models / API keys for the desktop app are configured inside the app (its setup window), not via shell env vars. Advanced: the app can also attach to an externally-run CLI gateway via `OPENSQUILLA_DESKTOP_GATEWAY_URL`.
4. Jump to **Configure browsa** below.

**Way B — Command line**

1. **Install & start** the gateway (uv provides Python 3.12):

```bash
uv tool install --python 3.12 "opensquilla[recommended] @ https://github.com/opensquilla/opensquilla/releases/download/v0.5.5/opensquilla-0.5.5-py3-none-any.whl"
opensquilla gateway start
# → running: http://127.0.0.1:18791
```

2. **Let the extension in** — the CLI gateway reads `~/.opensquilla/config.toml`. Add the same `[cors]` block as in Way A. The gateway's model routing is configured here too (see OpenSquilla's own docs; LLM keys typically come from the environment the gateway is started with).
3. **Restart the gateway** (`Ctrl+C`, then `opensquilla gateway start` again) — the config is read once at startup.
4. Jump to **Configure browsa** below.

**Configure browsa (same for both)** — open ⚙ Settings, select the **OpenSquilla** tab:

| Field | Value |
|---|---|
| Base URL | `ws://127.0.0.1:18791/ws` — use the URL your gateway actually shows (desktop: its settings; CLI: the `running:` line) |
| API Key | only if your gateway requires a token (optional) |

**Ping** to verify — it performs the real WebSocket handshake, so a green ping proves both connectivity and the origin allowlist.

Origin-guard fine print (both ways): the listing is an exact string match (`*` does nothing). The snippet value covers the **Chrome Web Store build**; a **sideloaded build has a different ID** — loading the repo folder directly always shows `chrome-extension://apoodheofdhglelbnmggeokbhampbmgn` (pinned by the repo manifest's key), while a build unpacked from the release zip gets an ID derived from its folder path on your machine. Either way, read the live value at `chrome://extensions` → browsa → **ID** and append that origin to the list (multiple entries are fine). Since v0.5.5 the guard accepts exactly-listed non-http(s) origins on loopback (the `ws://` scheme maps to `http`; `wss` is rejected — use `ws://` for a local gateway).

Notes: each browsa conversation maps to one gateway session (gateway-assigned key, reset when you clear browsa's history).

- chat history lives on the gateway side — browsa forwards your text; the 📎-attached page rides along on the next message, then lives in the gateway's own transcript
- a huge page (over 60k chars) is uploaded as a `page-context.md` document the agent reads with its own tools
- page figures ride along as image attachments (a text-only router model degrades to text automatically); replies cite them as `[图1]`, `[图2]`; pasted screenshots stay in browsa's own history and are not forwarded yet
- this protocol has no system-prompt field — the reply-language preference is prepended to the message

</details>

<details>
<summary><b>💬 LLM providers</b> — OpenAI · Anthropic · Ollama · Groq · LiteLLM · any compatible endpoint</summary>

Any endpoint that speaks OpenAI **Chat Completions** (`/v1/chat/completions`), OpenAI **Responses** (`/v1/responses`), or **Anthropic Messages** (`/v1/messages`).

Open ⚙ Settings → **LLM Providers**. An empty **LLM 1** slot is reserved for you — fill it in and hit **Save**. Providers live as tabs on one card; add more anytime with the **＋** tab at the end of the tab bar:

| Field | Value |
|---|---|
| Alias | a name you choose (e.g. "My OpenAI", "本地模型") — shown in the sidebar dropdown so multiple providers stay distinguishable |
| Base URL | e.g. `https://api.openai.com` |
| API Key | your API key |
| Model ID | Required. Enter a model ID and press **Enter** or **＋** to add it; **✕** removes a model. Comma-separated input adds several at once. Each appears as "Alias · model" in the sidebar dropdown |
| API | the protocol this endpoint speaks: Chat Completions / Responses / Anthropic |

Add as many LLM providers as you like; each picks its own protocol and carries its own alias. A single card can also carry several Model IDs — one card covers an entire gateway hosting dozens of models. Use the **✕** on a card to remove it (the built-in agent cards — Hermes, OpenSquilla, OpenCode, Agent Bridge — are fixed and not removable).

</details>

## What browsa reads

Click 📎 to attach the current tab — **Auto** mode (clean article text, falling back to DOM tree, then full page text) or **📷 Screenshot** mode (the visible tab, for multimodal models). Attaching a PDF or Office document — or a page that turns out to be one — is automatic; no mode to pick.

| You're reading | What browsa sends |
|---|---|
| Articles & docs | clean article text; the site's `llms.txt` instructions folded into the context |
| PDFs & papers | in-browser parsing of tables, headings and columns. For severely garbled Chinese text, a second local pass checks individual pages and preserves existing tables. Section titles and page numbers are aligned row by row in supported contents pages. Checks readable Chinese labels, values and units together on each row. When a page fails validation, readable text stays intact, consecutive replacement marks collapse into one and separate excerpts mark omissions with […]. Questions wait for active PDF summaries and use the original on failure. With automatic summaries enabled, the default threshold is 100,000 characters. A partially recovered PDF also qualifies if it exceeded that threshold before repeated replacement marks were collapsed and still exceeds 128 KiB afterward. Custom thresholds use only the final character count. Summaries retain the image order and captions. Conflicting table captions or units prevent cross-page merges. Text positions help correct interleaved columns, stray Chinese spaces, split English words and subscripts or superscripts. Also repairs wrapped Chinese headers and selected scientific tables. Where page boundaries can be verified, joins split sentences and continued tables with source pages per row. Uses bookmarks or numbered headings for section navigation; figure regions cropped and sent as images to vision models, cited as `[图N]` (same contract as web article images); scanned documents auto-attach their first ≤12 pages as images for vision models to read |
| Office documents (`.docx` `.pptx` `.xlsx` `.epub` `.odt` `.rtf`…) | converted to Markdown on-device via docling-wasm — headings, lists and tables keep their structure |
| Videos & podcast episodes | transcript with clickable `[mm:ss]` timestamps; subtitle-less videos auto-transcribed (ASR, optional — an ASR key in Settings: Volcengine Ark or Alibaba Cloud Bailian) or visually analyzed together with the speech; Xiaoyuzhou episodes transcribe the same way. Long jobs continue in the background: closing the sidebar does not cancel them, and re-attaching resumes from the task/file checkpoint |
| GitHub repos & file pages | file pages fetch the raw source from `raw.githubusercontent.com` — markdown and code keep their structure; repo pages attach structured metadata (description, topics, license, stars) plus the raw README, so the About sidebar stops being discarded as nav chrome |
| Feishu / Lark docs | the page's editor block structure parsed directly — headings, lists, and **table rows & columns** survive |
| Complex pages | the page's own network requests observed and read directly — subtitles, comments, article source (YouTube, Bilibili, 小红书, and more). XHS notes attach **with their photos** (best scene variant per image); Zhihu answers & columns read the API's **full text** (long answers no longer cut off by the collapsed "read more"), with the article's inline images attached; Juejin articles come through as **Markdown source with their images**; Geektime course figures and Xueqiu post images attach too; long posts on X come through with **full text and photos** (quoted posts keep their content too); Reddit reads the post's own JSON API first, **galleries attach with their images**; multi-part Bilibili videos take the subtitles and creator chapters of the part you're on |
| Selected text | structure preserved — tables, lists and links convert to Markdown on attach, not bare plain text |

Highlight text on a page and the **floating toolbar** appears: **Explain** and **Translate** answer inline — a streaming card right next to the selection, no panel needed — while **Ask** and **Summarize** (and the right-click menu) ride into the panel. No need to click 📎.

## Features

The full reference lives here:

<details>
<summary><b>Chat</b> — streaming, thinking blocks, diagrams, follow-up…</summary>

Switching sessions mid-reply never kills the reply: it keeps running in the background and is saved to the session it started in (marked with a pulsing dot in the drawer until it lands). Stopping a reply yourself keeps whatever already streamed, marked as interrupted — long thinking never evaporates. If the extension background stops unexpectedly, reopening attempts to recover saved text or tool steps; steps with no observed result are marked as unknown.

| Feature | What you get |
|---|---|
| **Streaming replies** | tokens appear as they arrive; click **■** in the composer or press `Esc` to stop |
| **Think blocks** | `<think>` / `<thinking>` content in a collapsible block, auto-collapsed after streaming |
| **Markdown & highlighting** | full GFM (tables, code blocks, lists); 40+ languages via highlight.js; `diff` blocks color `+` green / `-` red |
| **Fold by heading** | click any heading in a reply to collapse or expand the content under it (down to the next heading of the same or higher level, sub-headings included); hover a heading to see the chevron, which stays visible while folded; an in-conversation search hit inside a folded section expands it |
| **Reply contents** | replies with 3+ headings get a "Contents" chip on a line of its own under the source label: it opens the reply's heading list, indented by level with your current position marked, and clicking an entry scrolls there and flashes the heading (unfolding it first if it was folded); on long replies that line stays pinned at the top of the transcript |
| **Your code renders too** | paste a ```` ``` ```` fenced block in the composer and your own bubble shows it as a highlighted code block with a copy button; no language tag needed (auto-detected). Everything else in your message stays byte-for-byte as typed — no markdown re-interpretation of your words |
| **LaTeX** | inline `$...$` and display `$$...$$` via KaTeX — formula-heavy messages offloaded to a Web Worker so the panel doesn't jank; mind-map formulas render as native MathML, and formula labels inside Mermaid / ECharts / DOT use that renderer's own scripts/Unicode (no fake LaTeX support) |
| **Mermaid · ECharts · Markmap** | ` ```mermaid ` / ` ```echarts ` / ` ```markmap ` code blocks render inline, each with a zoom / copy / export-PNG toolbar (mouse drag, keyboard +/−/arrows, trackpad or two-finger pinch); just ask for a chart or mind map — the model knows the format. Mermaid flowcharts can switch between horizontal and vertical layout in one click (a wide diagram no longer shrinks into an ant colony in a narrow side panel), re-layout automatically when you drag the panel wider or narrower, and break long Chinese/Japanese labels at punctuation. If a Mermaid block fails to parse, one click sends it back to your model for a fix — the repaired diagram is validated locally before it replaces the broken one |
| **Molecules · Proteins · Graphs** | ```smiles / ```pdb / ```dot code blocks render live too — 2D structure and reaction diagrams drawn by RDKit with a molecular property line (MW, logP, TPSA, H-bond donors/acceptors; chemically invalid SMILES are rejected with the source kept), interactive protein 3D from a PDB ID or an AlphaFold ID (Mol* viewer: hover any residue for its identity, sequence strip included, AlphaFold models colored by pLDDT confidence), and Graphviz DOT figures (neural-network architectures, dataflow, dependency graphs; `_k` / `^{T}` in labels render as real sub/superscripts instead of literal underscores); each with copy / export controls |
| **Images in replies** | click any figure to open it full-size (wheel/trackpad zoom, drag to pan once zoomed, double-click to toggle, `Esc` or click the backdrop to close); or resize it in place — hover a reply image and a small handle appears at its bottom-right corner, drag sideways to change its width and it stays that size. Sizes are remembered per image, so they survive panel reopen and session switches (icon-sized images get no handle). Body-image size limits share the same budget regime as `[图N]`-anchored figures |
| **Follow-up ("追问")** | select any text inside a reply to open a scoped side-conversation about just that excerpt, without touching the main history; the selected passage stays highlighted in the reply (also after reopening the side panel); the card folds down to its quote or closes with the X; reopening the side panel restores it folded, with the Q&amp;A one click away (it lives only in the current browser session — closing the card deletes it); fully resizable; paste images into the card, same as the main composer; the input's ↑/↓ recalls follow-up questions only; quoted formulas render as math; images inside the selection (inline figures, screenshots) ride into the quote and ship with every follow-up turn; in video conversations, timestamps generated inside the card are clickable too |
| **Outline rail** | from 4 turns on, a quiet tick rail tracks the conversation — click to jump, hover to preview |
| **Edit & resend · Regenerate** | ✏ edits and resends any user message; ⟳ re-runs any assistant reply |
| **Queued follow-ups** | typing while a reply streams queues your message; it sends automatically once the stream ends |
| **Error cards** | provider errors classified into plain language (auth / rate-limit / timeout / network / 5xx), raw error expandable and copyable |
| **Copy & timestamps** | ⎘ copies the full raw Markdown; hover any message to see its send time |
| **Reply source labels** | every reply is stamped with the provider / agent that produced it (same name as the sidebar dropdown); switching to an agent asks whether to carry the conversation over as its first message or start a new session (sending without choosing continues without context) |

</details>

<details>
<summary><b>History & sessions</b> — drawers, search, export…</summary>

| Feature | What you get |
|---|---|
| **Sessions** | save the conversation as a named session; browse and restore from the 🕐 drawer; pin favorites above the list. If the conversation a background reply belongs to gets deleted mid-turn, the reply is preserved in a recreated "Recovered turn (…)" session instead of being written into whatever conversation is on screen |
| **Search everywhere** | `Ctrl+F` across all messages in a conversation; the drawer filters sessions by title **and** message content (content-only hits flagged) |
| **Export** | any session as a Markdown file |
| **Safe deletion** | two-step armed delete for sessions; multi-select messages for batch deletion; clearing all messages requires confirmation |

</details>

<details>
<summary><b>Input</b> — images, drafts, quick actions…</summary>

| Feature | What you get |
|---|---|
| **Image attachments** | drag-and-drop or paste images into the composer (for multimodal models) |
| **Input history & drafts** | ↑/↓ recalls previously sent messages for editing; ↓ past the newest entry restores your draft; an unsent draft survives closing the panel |
| **Slash commands** | type `/` for completions — see the table below |
| **Quick actions** | one-click Summarize / Key Points / Explain / → 中文 / Outline above the composer |
| **Selection toolbar & context menu** | highlight text on any page: Ask · Explain · Translate · Summarize — Explain / Translate answer inline (streaming, in place); Ask / Summarize and the right-click menu go to the panel |

</details>

<details>
<summary><b>Settings</b> — system prompt, languages, llms.txt, auto-summarize…</summary>

Everyday settings are shown directly: interface language, providers, system prompt / reply language, and chat preferences. **Advanced** holds options for the selection toolbar, `llms.txt`, deep extraction, and ASR; leave it collapsed if you don't need them. LLM and Agent provider groups also collapse independently — switching agents keeps a collapsed LLM group closed.

| Setting | What it does |
|---|---|
| **System prompt** | prepended to every conversation as `role: system` — set reply language, tone, and format rules here |
| **Reply language** | force replies in a specific language regardless of page language. Selection actions also follow this preference; in Auto they use the UI language. |
| **UI language** | English, 中文, 日本語, 한국어, Español, Português, Русский, or Auto (follows the browser) — applies immediately to the panel, floating toolbar and right-click menu, no page reload |
| **Selection toolbar & llms.txt** | toggle the floating toolbar on text selection; on 📎, the site's LLM instructions are fetched once and baked into the attached page context — kept out of the system prompt so the prompt prefix stays byte-stable across turns (prompt-cache friendly) |
| **Thinking level** | per-model reasoning depth (`auto` sends nothing; then the model's own ladder — GLM/Qwen-class is an on/off toggle, GPT/Claude-class is low→max effort). The choices follow the model id you filled in, and the request fields adapt to each API dialect (`reasoning.effort` / `thinking`+`output_config` / `enable_thinking`…) automatically; each model can override its level on the card, and the public models.dev catalog can be imported to fill in options for models the built-in rules don't know (options only — your provider config is never rewritten) |
| **Reading preferences** | message font size, message font (system default / serif / monospace, diagrams follow), send shortcut (Enter / Shift+Enter), thinking-block auto-collapse |
| **Multimodal video understanding** | the provider for subtitle-less videos (Alibaba Cloud Bailian by default; Volcengine Ark also supported): API key, language, hotwords, subtitle source — with a one-click Test-connection button. Long transcriptions run in a hidden extension document, so closing the sidebar does not cancel them; re-attaching resumes from the taskId or uploaded-file checkpoint |
| **Auto-summarize long attachments** | automatic — pages or transcripts over the threshold (default 100,000 chars) are chunked, summarized in parallel, and merged in the background; `[mm:ss]` markers are preserved so seek links keep working; any error fails open to the original text |
| **Deep extract** | on by default — before attaching, browsa expands collapsed sections and pages through paginated content so far more of the page reaches the model; it all runs quietly in background tabs, never scrolling or clicking the page you are viewing |

</details>

### Slash commands

Type `/` in the composer to see autocomplete. All commands accept extra instructions — `/summarize focus on the methodology`:

| Command | Prompt sent to the model |
|---|---|
| `/summarize` | 3–5 bullet summary |
| `/translate` | Translate to Chinese |
| `/rewrite` | More concise rewrite, keeping all facts |
| `/explain` | Explain for a beginner in simple language |
| `/outline` | Nested outline of headings only |
| `/keypoints` | Top 5 takeaways |
| `/prompt` | Show the current active system prompt (not sent to the model) |

## Keyboard shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+Shift+H` | Open / close side panel |
| `Enter` | Send message (configurable in Settings) |
| `Shift+Enter` | New line |
| `Ctrl+K` | Clear messages (with confirmation) |
| `Ctrl+/` | Cycle context mode (Auto ↔ Screenshot) |
| `Ctrl+F` | Open in-conversation search |
| `Esc` | Cancel stream / close search / close drawer |

## How it works

<details>
<summary><b>Code map</b></summary>

- **`background.js`** — MV3 service worker, single message router; streaming via per-turn ports, auto-summarize for oversized attachments.
- **`sidepanel.js`** — chat UI orchestrator; rendering (Markdown/Mermaid/Markmap/KaTeX/ECharts), sessions, search, follow-up each live in `lib/sidepanel/`.
- **`lib/`** — page extraction (Readability cascade + XHR interception), SSE streaming clients (`/v1/chat/completions`, Hermes `/v1/runs`, the opencode / agent-bridge agent clients), `chrome.storage.local` wrapper, content scripts.

The [wiki](https://github.com/xiaohuzai/browsa/wiki) expands each of these into a full chapter — Architecture, Rendering Pipeline, Storage Model, Providers and Agents, ASR, Security Model, Design Decisions, Contributing.

</details>

## Browser compatibility

Chrome / Edge 116+ (primary target); Brave 1.56+ should work (same Chromium surface). Firefox is not supported (no `side_panel` API).

## Security

- API keys are stored locally in `chrome.storage.local` and used to authenticate with your configured services. Local storage does not mean the keys are never transmitted.
- Attached page content, questions, and conversation context are sent to your selected model or agent. Optional transcription / audiovisual analysis also sends media to the configured analysis service.
- Before page context is sent, browsa masks recognized credentials in URLs (such as token, password, signature, and session parameters). This is not a general-purpose scrubber for sensitive page text. URLs browsa itself fetches (media, images) are untouched.
- PDFs are parsed locally (WASM + pdf.js); extracted text and figure images can be sent to your configured provider. Local parsing does not mean all extracted content stays on the device.
- LLM replies are sanitized with DOMPurify before rendering (blocks `data:image/svg+xml` sources; Mermaid's SVG output is stripped of `<script>` / event-handler attributes).
- Content scripts only observe network requests; they never modify or block them.

## Community

Scan a code, add the maintainer as a friend (note "browsa"), and you'll be let into the WeChat / Feishu group — usage tips, feedback, and update news live there; or post on [GitHub Discussions](https://github.com/xiaohuzai/browsa/discussions).

| WeChat (note "browsa") | Feishu (note "browsa") |
|:---:|:---:|
| <img src="docs/assets/community/wechat.png" width="200" alt="WeChat personal QR code — add with note browsa" /> | <img src="docs/assets/community/feishu.png" width="200" alt="Feishu personal QR code — add with note browsa" /> |

## License

[MIT](LICENSE) — free to use, modify, and distribute.

---

<p align="center">
  <sub><b>browsa</b> — read anywhere, ask anywhere.</sub>
</p>
