# Navy AI Coder

**The local-first AI coding agent for VS Code that asks before it acts.** Run it on a local model with Ollama or LM Studio, or bring your own key for OpenAI, Anthropic, Gemini, DeepSeek and nine more. There is no Navy account and no telemetry: nothing leaves your machine except what goes to the model you picked. And the extension ships with **zero runtime dependencies**, so installing it adds no npm supply chain of its own.

- **Nothing happens without you** — every file change is a diff you approve, and every command, dev server, MCP call and browser launch asks first, behind a gate of its own. Optional sandboxing (Docker, WSL containers, or the OS's own sandbox) adds a second layer underneath.
- **`/audit`** scans your own project for what a supply-chain attack actually looks like: install hooks that pipe `curl | sh`, code that reads your SSH or cloud credentials, obfuscated payloads, build files that download and run.
- **`/playthrough`** tests your web app in a real Chrome the way a human tester would, checks each screen for accessibility problems, and compares it against a saved baseline. Every screenshot it takes appears in the chat, click to enlarge.
- **`/goal`** — say what done looks like, and Navy keeps working until that is *verified*, not until the model says so. Each time it tries to finish, the goal is checked against evidence, and it is sent back with what is missing until the goal is met or you stop it.
- **Specialist models** let your main model hand a sub-task to another model you chose for it — so a main model that can't see images asks your vision model to look, and carries on with the answer. Set them up in Settings → Specialists.
- **Made for local models too** — a small model gets a reduced tool set, so the tool list doesn't swallow its context window.
- **In CI as well** — `navy audit` and `navy playthrough` run headless from the command line or as a GitHub Action, with exit codes a pipeline can act on. See [Command line and CI](#command-line-and-ci).

> **Preview release** — core features are stable. Report bugs at [github.com/zrnge/navy-coder/issues](https://github.com/zrnge/navy-coder/issues).

---

## Features

- **Agentic tool loop** — Navy reads files, searches the codebase, runs commands, and applies edits autonomously until the task is done, remembering what it actually did (files read, commands run and their exit code) across the whole conversation, not just what it said it did
- **Diff approval gate** — every file change is shown as a side-by-side diff; you approve or reject before it's written
- **Queue a prompt while Navy works — and take it back** — anything you send during a running turn waits its turn, and its own bubble carries a Cancel button for as long as it is still waiting; cancelling leaves your text in the transcript, marked as never sent, rather than deleting what you wrote or forcing you to Stop the running turn to get rid of it
- **Multiple projects, multiple chats** — a tab strip holds several conversations per project (a running turn keeps streaming in a background tab while you work in another), and Navy remembers every project you've ever opened in a small catalog (`projects.json`, in VS Code's storage for Navy) so you can jump back into one without re-browsing for its folder — picking one offers to replace the current workspace or add it alongside what's already open
- **18 AI providers** — Ollama (local, or Ollama Cloud with nothing installed), LM Studio, OpenAI, Anthropic Claude, DeepSeek, Google Gemini, xAI Grok, z.ai, Groq, OpenRouter, Moonshot (Kimi), Alibaba Qwen, MiniMax, Xiaomi MiMo, DeepInfra, OpenCode Zen, OpenCode Go, and any custom OpenAI-compatible endpoint — with a native path for Anthropic extended thinking and Gemini's thinking/tool-call signatures, not just an OpenAI-compatible shim. Five thinking levels, from Fast to Extra high and Max for the models that reason deeper than High — Claude Opus 4.7 and later, OpenAI's GPT-5 reasoning models — each provider sent the nearest level it has. The model's reasoning is surfaced in a collapsible **Thinking** block — collapsed by default, there when you want it
- **Per-provider API keys** — switch providers without losing other keys; keys live in VS Code's OS keychain, never on disk
- **Opt-in cross-provider failover** (`navy.providerFallbacks`) — an ordered list of backup providers Navy falls through to on a genuinely transient failure (rate limit, outage, network error) — never for an auth/quota/context-length problem, and every fallback attempt is announced in the chat before it runs
- **Running cost estimate** — a cumulative token counter with an approximate $ cost for well-known hosted models, priced per turn using whichever provider actually served it; local models always show $0, and `navy.modelPricing` prices anything the built-in table has never heard of rather than making you wait for a release
- **A search that admits when it is degraded** — `search_files` uses VS Code's bundled ripgrep when it can find it. When it can't, the JavaScript fallback labels every answer it gives, because "No matches" from a bounded walk reads exactly like "No matches" from a full-tree search — and the model would otherwise conclude the string is absent and reason from that
- **Retrieval that scales to large codebases** — `find_relevant_files` ranks every source file in the project from a local index: BM25, so a rare identifier outweighs a word every file uses; built in the background and kept current as files change; and each hit names the line that defines what was asked about. On a 7,400-file codebase it put the defining file first for 59.5% of plain-word queries and in the top five for 86.5%, against 3% and 5.5% for the bounded walk it replaced, at about a millisecond a query. Semantic embeddings (chunked per file) and real LSP symbol matches blend in on top, and the repository map the model sees carries a one-line function/class outline per file
- **Reduced tool set for small models** (`navy.reducedToolset`) — the full ~28 tool schemas ride on every request, which is a real tax on a 7B local model's context and measurably worsens its tool choice; a small local model (Ollama/LM Studio, ≤9B-named or ≤16k effective window) is instead offered a lean core covering read → edit → verify, and unlocks the full set mid-turn with one `request_more_tools` call when the task needs it — a context optimization, never a permission change
- **`delegate_research`** — the model can spin off an isolated, read-only sub-agent for a broad investigation, getting back only the written conclusion instead of filling the main conversation with every file it looked at
- **Opt-in sandboxing, three backends** (`navy.sandboxMode`) — a second layer of isolation under the approval gate. `docker` runs commands inside a container built from the project's own `.devcontainer`/`Dockerfile` (or `navy.sandboxImage`), on any OS. `wsl` gives Windows the same container isolation through WSL Containers (`wslc`), with no Docker Desktop (needs WSL 2.9.3+). `native` uses the OS's own sandbox with nothing to install — `sandbox-exec` on macOS, `bubblewrap` on Linux — confining writes to the project and temp, and blocking reads of SSH and cloud credential stores. None of them ever falls back to running unsandboxed: if it can't proceed it refuses and says why. The network is not restricted under `native` — see [Safety](#safety)
- **Opt-in persistent background processes** (`navy.persistBackgroundProcesses`) — let a dev server survive a window reload instead of being killed, with its output logged to a file and Navy offering to stop it if you reopen the project with one still running
- **MCP servers: tools, resources and prompts** — plug in any Model Context Protocol server, local (stdio) or remote (streamable HTTP), same config format as Claude Desktop (`navy.mcpServers`). A server's **tools** become tools the model can call; its **resources** are reachable through `list_mcp_resources` and `read_mcp_resource` (two tools between all of them, because a server can expose hundreds and one schema each would cost more context than the data is worth); its **prompts** become slash commands — `/mcp:<server>:<prompt>` — because a prompt is a template *you* invoke, not something to hand the model. All three are capability-gated: a server that doesn't declare resources is never asked for them, and the resource tools aren't offered to the model unless something has some. Remote servers currently authenticate with a static header only — OAuth is not implemented
- **Prompt caching on Claude** — repeated agent steps reuse the cached prefix: several times cheaper and faster
- **Auto-compact for long turns** — every step of a turn re-sends the conversation so far, so a long turn (a `/goal` above all) costs more with every step and walks toward the edge of the window. Once a running turn passes `navy.autoCompactAt` percent of the context window (50 by default, and never more than `navy.autoCompactMaxTokens`, 150k, whatever the window), Navy has the model summarise the turn's older steps — what was done, what was found, which commands passed or failed, what was tried and did not work, and where it stands — and carries on from that. The request (a `/goal` brief included), Navy's own exact record of files and commands, and the most recent steps stay word for word; the cut always falls between steps, so no tool call loses its result, and a second compaction folds the first summary in instead of stacking it. If the summary call fails, a one-line-per-step list takes its place. Each compaction shows in the turn as a note you can expand to read the summary, and its model call is counted in the cost estimate. The threshold counts the tool schemas sent with every request, but a compaction is triggered by the turn's own growth — a fifth of the threshold first, then another quarter since the last one — so a small local model or a long chat, whose system prompt and history alone fill the threshold, is not summarised on every step. The summary's input and length are sized to the model's window, it runs at the Fast thinking level, and its reasoning stays out of the chat. Anything compacted or pruned away can be read again for real (the read cache forgets it). With auto-compact on, earlier turns are condensed into the chat's summary once they pass half the threshold, so every step of a long chat does not re-send half the window of history; the old pruning at the window's edge stays as the backstop
- **Web search** — built-in search via DuckDuckGo (no key needed), Brave Search, or Tavily
- **Terminal cards** — every command shows an IN/OUT card in the chat with live output, exit status, and expandable logs
- **Dev server management** — start, monitor, and stop your dev server from the chat, with live server-URL detection
- **Git integration** — status, diff, log, and blame tools available to the agent
- **Independent syntax verification** (`check_syntax`) — real parsers/toolchains (JSON, `node --check`, and Python/Go/Rust/TS/Ruby/PHP/Bash when installed), not just whatever language extensions happen to be installed
- **Your shell, not an assumed one** (`navy.shell`) — commands run through `cmd.exe` on Windows and `sh` elsewhere by default, and `powershell`, `pwsh`, `sh` or `bash` can be selected explicitly. The choice reaches all three things that have to agree: what gets spawned, how Navy quotes arguments it builds, and which dialect the model is told to write — so picking PowerShell stops Navy telling the model to write `cmd.exe` syntax
- **Multi-root workspace aware** — search and file tools can target a sibling folder explicitly in a multi-root workspace, not just the active project root
- **Rename & delete are undoable** — transactional undo/redo across edits, renames, and file deletions; structural `rename_symbol` uses the real language server when one's available
- **Rewind the conversation, not just the files** — click **Edit** under any message you sent (or run *Navy Coder: Rewind Conversation*) to put the chat back to just before you asked it. Undoing a bad turn's files was never the whole problem: the model still held every wrong assumption that produced them, including its own account of edits you had just reverted, and the next turn built on it. Rewinding discards those turns, restores the session digest to what it was, and offers to undo the files those turns changed — that part is redoable, the transcript is not, and the confirmation says so
- **Inline completions** — ghost-text suggestions as you type (opt-in; `navy.completionModel` can point at a small, fast model). Typing through a suggestion costs no request at all; with code to the right of the cursor only the rest of the line is asked for; Ollama and DeepSeek get real fill-in-the-middle requests; and a local completion model is loaded before your first keystroke and kept loaded between pauses
- **Code Lens** — "Ask Navy" buttons above functions in the editor
- **Read aloud & dictation** — a speaker button reads any message out as prose (not punctuation), and a microphone button transcribes speech into the prompt box, where you review and send it yourself. VS Code webviews cannot reach the microphone ([microsoft/vscode#250568](https://github.com/microsoft/vscode/issues/250568)), so dictation runs in your browser via a token-gated loopback page and streams the words back — see [Privacy](#privacy)
- **`/audit` — a supply-chain scan of your own project** — run it any time to check the repository for the things a supply-chain attack actually looks like: a `postinstall` hook that pipes `curl | sh`, a dependency resolved from a git URL instead of the registry, code that reads `~/.ssh` or `~/.aws/credentials`, an `eval(atob(...))` payload, a `fetch` to a hardcoded external host. It covers compiled languages too — C, C++, Java, C#, Swift — with rules for their own constructs (`system()`/`popen()` on a runtime value, `/bin/sh -c`, an `LD_PRELOAD` injection, `dlopen` of a runtime path, a socket to a hardcoded IP), and it reads the **build files** where the C/C++ attacks really hide — `Makefile`, `CMakeLists.txt`, `configure`, `Dockerfile` — for a step that downloads-and-runs, the shape of the xz/liblzma backdoor. It reads **every** text file, whatever the language — there is no allowlist to leave your stack out — and skips only the binary, generated, and prose files that would just add noise. Navy's own code does the scan deterministically — same files, same findings, every run — and only then hands the *hits* to the model to judge and explain, so you get a short list of real signals rather than a wall of pattern noise. Recently-changed files are flagged first, because an attack that just landed is the one that matters.

  Two modes: **`/audit`** is that fast, reproducible pattern pass. **`/audit deep`** cuts the leash — the model reads the project with its own tools (`read_file`, `list_files`, `git`) and reasons about supply-chain risk in whatever language and ecosystem it actually finds, seeded by the scan's hints but not capped by them, and grounded so it quotes the real line instead of inventing one. It runs even when the pattern scan is clean, because a fixed set of patterns having nothing to say proves little
- **`/goal` — work until the goal is met** — an ordinary turn ends when the model decides it is done, and models decide that early: a fix reported but never run, a green check that is not the one that matters, a hard task ended by describing what to try next. `/goal` moves that decision to evidence. Type what done looks like:

  ```
  /goal the login form rejects a wrong password with a visible error
  /goal all tests pass --check "npm test"
  ```

  Every time the model tries to finish, Navy checks the goal. With `--check`, it is met only when that exact command was run **after the last change to the files** and exited 0 — the model runs it with `run_command`, so it goes through the same approval gate and sandbox as any other command; Navy never executes it on its own. Without `--check`, an independent verifier call (no tools, so it can only answer) compares the goal with Navy's own record of the turn — files written, commands and their exit codes, the diff — and treats the model's report as a claim, not evidence. Not met: the model is sent back with exactly what is missing, and pushed harder as the misses pile up — to change approach every third failed check or when it tries to finish without doing anything new (which also hands the turn to `navy.escalationModel`, if you set one), and to write a test that encodes the goal. It is told never to fake success (no weakened or skipped tests, no hard-coded output), and to ask you with `ask_user` rather than stop when only you can unblock it. A looping stretch of reasoning no longer ends the turn either; the model is told to drop it and change approach.

  A goal is given what a message is given: the active file when **Context** is ticked, the model picked in the panel, attached files and pasted images. Attached text stays with the goal, so a resume still has it.

  Only you end a goal: **Stop** pauses it, `/goal clear` drops it, and it ends itself when verified. A turn cut off by a *transient* failure — a timeout, a rate limit, an outage, a dropped connection — resumes on its own (after 5s, 15s, then 45s) before the goal pauses and says why. Any other failure pauses the goal at once, because retrying cannot fix it: a bad key, no quota, or a `403 Forbidden` from the provider's gateway (an edge firewall, e.g. in front of Ollama Cloud, refusing the request — often for a burst of very large requests, or for what the request contains) — retrying there only makes a block last longer. Three unreadable verdicts in a row pause it too, since sending the model round again would not fix the verifier. The goal shows in a bar above the composer — its state, how many checks it has had, and why the last one said what it said — with **Resume** and **Clear**, and each check is drawn in the turn where it happened. `/goal` alone reports it, `/goal resume` picks a paused one back up, and a goal is saved with the chat (one interrupted by closing the window comes back paused, never running on its own). Each check without `--check` is one extra model call, counted in the turn's cost estimate; the verifier's reasoning stays out of the chat, and it thinks at no more than Medium whatever level the turn uses. The verifier judges everything the goal has done across all its turns — a goal resumed after a Stop or a provider error is checked on the work of the earlier turns too, not just the resumed one.

  **Scope.** A goal works unattended, so it does not act on systems that may not be yours without asking. During a goal, a command, background process or page that reaches a host outside this machine waits for your approval — even with commands auto-approved — showing which host and why. **Once** runs it; **Allow for this goal** runs it and stops asking about that host for the rest of the goal. Source and package registries (GitHub, npm, PyPI and the like) are allowed by default so cloning and installing never stop a goal; change the list with `navy.goalAllowedHosts`. The check reads the command text, so a script that opens its own connections is not seen.

  **Checkpoints.** No turn has a step limit, so a long one checks in: every `navy.turnCheckpointTokens` tokens (5M by default) it pauses between steps and asks **Keep going?** — one click carries on, typed words carry on as guidance, and while it waits it spends nothing. `0` turns it off; a goal with its own `--budget` uses that instead. A very long turn also folds its earlier steps out of the panel behind a **Show N earlier steps** button, so the panel stays responsive however long it runs.

  **Budget.** A goal has no limit by default, so it can spend a lot. Add one with `--budget` (`/goal tests pass --budget 2m`, also `500k` or a plain number of tokens) or for every goal with `navy.goalTokenBudget`. Once a run of the goal has spent it, the goal pauses between steps and says so; **Resume** gives it the budget again. The goal bar shows the spend as it goes (`1.7M / 2M tok`), turning amber near the budget.

  **Steering.** `/goal resume <note>` adds to the goal — a correction, a hint, "it must also handle an empty file". Sent while the goal is running, the model hears it at its next step, no Stop needed; sent to a paused goal, it resumes with it. Either way the note becomes part of the goal and the verifier checks against it. The verifier can be wrong: on a goal it reported **Met**, **Reopen** in the bar (or `/goal reopen <what is wrong>`) puts it back to work, with the model told it is *not* met and what you said. Starting a new goal while one is running stops the old goal's turn.

  **When a goal pauses itself.** Besides Stop, a budget or a failure, a goal pauses — and says why — when sending the model round again cannot help: it tries to finish four times in a row without doing anything in between; you decline its `--check` command twice (it is told you declined it, not to run it again); or its `--check` is made to pass by changing what it checks. A passing `--check` that came with file changes gets one extra model call that reviews the diff for exactly that — a test skipped or loosened, the check script edited to succeed, the expected output hard-coded — and sends the model back if so; a review that fails or cannot be read never holds a real pass back. Without `--check`, the verifier now reads the end of what the latest commands printed, not only their exit codes. Rewinding the chat to before a goal was set clears it; rewinding into the middle of one pauses it there.
- **It asks when the request is ambiguous** — where a request could mean two different things that lead to different work, Navy puts the readings in the chat as options, marks the one it recommends, and waits. Answer by clicking, or just type it. It asks once, for real ambiguity — not for permission to do what you already asked for.
- **`/playthrough` — a visual QA pass in a real browser** — run it bare and Navy works out whether the open project is a web app, serves it, and plays through it in a real Chrome window you can watch; point it at a URL instead to test that page. It behaves like a human tester: it takes screenshots and **actually looks at them**, reads the page structure, clicks, types, submits forms, scrolls, and checks the console and network for the JavaScript errors and failed requests a user never sees. It drives the whole UI, not just the easy half: controls inside iframes, tabs a link opens, hover menus, keyboard-only paths, file uploads, drag and drop, native dropdowns, and the page at phone width — and it answers the `alert`/`confirm` dialogs that would otherwise stop a run dead. Every screenshot it takes appears in the chat as a thumbnail under the tool that took it - click one to see it full size, or open it in the editor's image viewer. Findings come back ranked by severity, each cited to the screen or console line that produced it — and if the project *isn't* a web app, it says so and stops rather than inventing a site to test.

  It drives Chrome over the DevTools Protocol on a **pipe** — no WebSocket, no open debugging port, and no browser-automation package, so the zero-dependency rule survives a feature that would normally cost Puppeteer. Every run gets a throwaway profile (your real cookies and sessions are never touched), Chrome's own sandbox stays on, only `http(s)` is reachable, and launching the browser goes through the same approval gate as any other command. Needs a vision-capable model to judge the visuals; on a text-only model it still catches functional, console and security issues

  Each important screen can also be checked for **accessibility** — missing alt text and labels, unnamed controls, text below WCAG AA contrast from the real computed colours, and a real Tab walk for focus order, keyboard traps and invisible focus — and for **visual regressions** against a saved baseline, with a diff image of exactly what changed. Baselines are kept in the project's folder under `~/.navy-coder/`
- **No telemetry, zero runtime dependencies** — nothing is sent anywhere except to the AI provider you configure; the shipped extension has no npm packages bundled in besides the code in this repo
- **Diagnostics you choose to share** — `Navy Coder: Export Diagnostics` assembles what a bug report needs (versions, provider, resolved shell, both approval gates, recent errors) into an *unsaved* editor tab. Nothing is written to disk and nothing is transmitted; API keys are never read into it, and paths, home directory and anything credential-shaped are redacted on the way in. You read it, then decide

---

## Installation

**From the VS Code Marketplace** *(recommended)*

Search for **Navy AI Coder** in the Extensions panel (`Ctrl+Shift+X`) and click Install.

**From a VSIX file**

1. Download the `.vsix` from the [Releases page](https://github.com/zrnge/navy-coder/releases)
2. Open the Extensions panel, click `···` → **Install from VSIX…**, and select the file

---

## Quick Start

### Local model (Ollama — no API key needed)

1. [Install Ollama](https://ollama.com) and pull a model:
   ```
   ollama pull qwen2.5-coder:7b
   ```
2. Open VS Code, click the **Navy** anchor icon in the activity bar
3. The provider defaults to **Ollama** — start chatting

### Cloud provider (OpenAI, Anthropic, etc.)

1. Open the Navy sidebar and click the **Settings** gear
2. Set **Provider** to your provider (e.g. `openai`)
3. Paste your API key — it's stored in VS Code's encrypted secrets, never on disk
4. Set the **Model** (e.g. `gpt-4o`, `claude-sonnet-5`, `deepseek-coder`) — leave it empty to auto-select the first available model for that provider
5. Start chatting

---

## Providers

| Provider | Key required | Notes |
|---|---|---|
| **Ollama** | No (local) · Yes (Ollama Cloud) | Local on `navy.host`, or set `navy.ollamaMode` to `cloud` to use ollama.com with nothing installed |
| **LM Studio** | No | Local OpenAI-compatible at `http://localhost:1234` |
| **OpenAI** | Yes | GPT-4o, o-series, etc. |
| **Anthropic** | Yes | Claude Sonnet, Haiku, Opus — native extended-thinking path |
| **DeepSeek** | Yes | deepseek-coder, deepseek-chat |
| **Google Gemini** | Yes | gemini-2.5/3.x — native path for thinking models |
| **xAI** | Yes | Grok models |
| **z.ai** | Yes | z.ai models |
| **Groq** | Yes | Fast inference; llama, mixtral, etc. |
| **OpenRouter** | Yes | Routes to 100+ models, grouped by vendor in the picker |
| **Moonshot** | Yes | Kimi models (api.moonshot.ai; set `navy.apiBase` for the mainland-China endpoint) |
| **Alibaba Qwen** | Yes | Qwen through Model Studio / DashScope (international endpoint by default) |
| **MiniMax** | Yes | MiniMax models (api.minimax.io) |
| **Xiaomi MiMo** | Yes | MiMo models (api.xiaomimimo.com) |
| **DeepInfra** | Yes | Hosted open models (GLM, Kimi, DeepSeek, Qwen, Llama and others), grouped by vendor. Only its chat models are listed, not its image, speech or embedding ones; context size and price come from DeepInfra's own list |
| **OpenCode Zen** | Yes | Pay-as-you-go models from the OpenCode console: Claude, GPT, Gemini and open models on one key. Its free-tier models are left out, as they answer the OpenCode client only |
| **OpenCode Go** | Yes | The OpenCode subscription plans (Go, Go Plus, Go Teams). A separate provider from Zen because it is a separate endpoint; Navy sends the session id Go requires |
| **Custom** | Optional | Any OpenAI-compatible endpoint; set `navy.apiBase` |

Model lists are fetched live from each provider's API where supported, so new models show up automatically.

---

## What the Agent Can Do

Navy runs an autonomous tool-use loop. The full tool set:

| Category | Tools |
|---|---|
| Read | `read_file`, `read_lines`, `list_files`, `search_files`, `search_codebase`, `search_docs`, `find_relevant_files` (keyword + semantic + LSP), `find_symbol`, `find_references`, `get_diagnostics` (one file, or the whole Problems panel), `check_syntax` |
| Write | `write_file`, `apply_edit`, `edit_line`, `delete_line`, `insert_after_line`, `delete_file`, `rename_file`, `rename_symbol` (structural, LSP-backed with a text fallback) |
| Shell | `run_command`, `run_tests` (auto-detected runner), `run_project`, `start_process` / `read_process_output` / `kill_process`, `get_terminal_output` |
| Git | `git_status`, `git_diff`, `git_log`, `git_blame` |
| Web | `web_search` (Brave / Tavily / DuckDuckGo), `fetch_url` |
| Browser | `browser_navigate`, `browser_snapshot`, `browser_screenshot`, `browser_click`, `browser_type`, `browser_hover`, `browser_press`, `browser_upload`, `browser_drag`, `browser_wait`, `browser_viewport`, `browser_tabs`, `browser_dialog`, `browser_network`, `browser_scroll`, `browser_evaluate`, `browser_console`, `browser_back`, `browser_forward`, `browser_close`, `browser_accessibility`, `browser_visual_check` — a real Chrome, driven over CDP (see `/playthrough`) |
| Delegation | `delegate_research` — an isolated, read-only sub-agent for broad investigations |
| Skills | `activate_skill` — load an installed skill's instructions, or one of its bundled documents |
| Memory | `remember`, `forget` — project facts that persist across sessions |
| Asking | `ask_user` — when a request could mean two things, the readings as clickable options (up to 6, one recommended, or several picks at once); when Navy needs something only you have — a URL, a path, a value, an account — a box to type it in, with likely values one click away; several questions in one card with one Send. A password, token or key goes in a masked field: the model gets it, the chat, the saved chat and any auto-compaction summary show `••••••`. Answered by click, by the card, or by typing in the composer; **Skip** lets Navy decide |
| External | Any MCP server tool you've configured, exposed as `mcp__<server>__<tool>` |

Every file-mutating tool goes through the diff approval gate (unless `navy.approvalMode` is set to `auto-approve`), and every edit is undoable. Anything that *executes* — shell commands, test runs, dev servers, background processes, MCP tools, launching the `/playthrough` browser — is gated separately by `navy.commandApproval`, which you have to turn off on its own.

---

## Slash Commands

Type `/` in the composer for the built-in prompts — `/fix`, `/review`, `/test`, `/problems` (everything the Problems panel and the project's own checker report), `/security`, `/audit` (supply-chain scan), `/playthrough` (visual browser test), `/goal` (keep working until a goal is verified), `/commit` and a dozen more.

**You can add your own.** A command is a markdown file: the filename is what you type, the body is the prompt.

```
.navy/commands/triage.md          →  /triage        committed with the project
.claude/commands/*.md             →  read as-is, if your repo already has them
<global storage>/commands/*.md    →  yours, in every project
```

`Ctrl+Shift+P` → **Navy Coder: New Slash Command** creates one and opens it; so does the *New command* row at the bottom of the `/` menu. A subdirectory groups related commands (`.navy/commands/db/migrate.md` → `/db:migrate`).

```markdown
---
description: Run the integration suite and triage what fails
icon: 🧪
hint: [suite name]
---

Run `npm run test:integration $ARGUMENTS`. For each failure, read the test,
read the code under test, and say whether it's the test or the code that's
wrong before changing anything.
```

Anything you type after the command replaces `$ARGUMENTS` — `/triage auth` runs it against `auth`. Leave `$ARGUMENTS` out and those words are appended instead, so a command does something sensible either way.

In the `/` menu, **alt-click** an entry to edit its file, or hover it and click **×** to remove it — that deletes the file, so Navy asks first and moves it to the trash where the OS supports one. Built-ins have no × since there is no file behind them.

A custom command **may shadow a built-in** — if your team's `/test` means something specific, name it `/test`; the menu shows which definition it is offering. Commands from a project only load in a trusted workspace, and a command is prompt text and nothing more: it cannot pre-approve a tool, skip a diff, or run anything by existing.

---

## Skills

A slash command is one you invoke. A **skill** is expertise the *model* reaches for when a task calls for it — and the difference that matters is what it costs to have installed.

```
.navy/skills/pdf-tools/
├── SKILL.md          # required: frontmatter + instructions
├── references/       # docs read only when needed
├── scripts/          # executable code
└── assets/           # templates, schemas
```

```markdown
---
name: pdf-tools
description: Extract text and tables from PDFs, fill forms, merge and split files
---

Use `pdftotext -layout` first; the default mode loses column structure...
```

Only the **name and description** are in the model's context — the body is read when it activates the skill, and `references/` one file at a time after that. A skill can carry a 400-line reference for about thirty tokens a turn.

Format is the [Agent Skills spec](https://agentskills.io/specification) verbatim, so skills written for other tools work here unchanged. Navy reads, in precedence order: its global storage, `~/.claude/skills/`, `.claude/skills/`, `.navy/skills/`.

**A skill grants nothing.** Its `allowed-tools` is parsed and shown so you can see what it *wants*, and never honoured as pre-approval — a repository must not be able to switch off the approval gate by shipping a file. Bundled scripts run through `run_command`, the same dialog and the same sandbox as any other command. Project skills don't load in an untrusted workspace; they're listed so you can see what's on offer.

Every skill is **also a slash command** — `/pdf-tools` loads it directly, no model selection involved. Picking the right skill from a one-line description is exactly what small local models are worst at, and a skill that never gets selected is pure context cost.

`navy.skills` is `auto` (default), `off`, or an explicit list of names. Every installed skill's description sits in every request, so Navy caps the total against the model's own context window and names in the output channel anything it had to leave out.

---

## Command line and CI

`/audit` and `/playthrough` also run headless, with no editor, so they can gate a pipeline. Navy has no runtime dependencies, so the command runs straight from a checkout — there is nothing to install:

```bash
npx github:zrnge/navy-coder audit --fail-on high
npx github:zrnge/navy-coder playthrough http://localhost:3000 --provider anthropic --model claude-sonnet-5 --fail-on major
```

Or as a GitHub Action:

```yaml
- uses: zrnge/navy-coder@v0.3.8
  with:
    command: audit
    args: --exclude "test/fixtures/**"

- run: |
    npm ci
    npm start &
    until curl -s http://localhost:3000 > /dev/null; do sleep 1; done
- uses: zrnge/navy-coder@v0.3.8
  with:
    command: playthrough
    url: http://localhost:3000
    provider: anthropic
    model: claude-sonnet-5
    api-key: ${{ secrets.ANTHROPIC_API_KEY }}
    fail-on: major
    args: --baselines tests/visual-baselines --report navy-playthrough.md
```

- **`navy audit`** is the same deterministic scan as `/audit`: no model, and the same findings for the same files every run. It exits 1 when anything reaches `--fail-on` (`high` by default), and inside GitHub Actions each finding becomes an annotation on its file. `--json` prints the findings for other tools, `--exclude` leaves out paths that hold attack samples on purpose, and `--triage` or `--deep` adds the model's review.
- **`navy playthrough`** is `/playthrough` in headless Chrome. The model ends its report with a `NAVY-RESULT` line of counts by severity, and the run exits 1 when anything reaches `--fail-on` (`critical` by default). Pass the URL of a server an earlier step started, or add `--allow-commands` to let Navy start it. Visual baselines can only be compared if they outlive the run: point `--baselines` at a folder you commit, or cache it.
- **A headless run is read-only.** The tools that change files are replaced with a refusal before the model sees them, and every command is refused unless you pass `--allow-commands` — except `/playthrough`'s own browser. Don't pass `--allow-commands` for pull requests from forks: it lets the model run commands in a checkout of code you haven't reviewed.
- **Exit codes:** `0` passed, `1` something at or above `--fail-on`, `2` the run could not finish — bad options, a model it couldn't reach, a timeout. Never a quiet pass. API keys come from the environment: the provider's usual variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) or `NAVY_API_KEY`. `navy --help` lists every option.

## Safety

- **Workspace trust** — in an untrusted workspace, Navy still reads files and answers questions, but every tool that executes code or sends data off the machine (shell commands, tests, dev servers, MCP servers, embedding upload) refuses at runtime. A repository's own slash commands and skills don't load there either: cloning something must not silently redefine what `/fix` means.
- **The dictation port is treated as the security surface it is** — bound to `127.0.0.1` on an ephemeral port, every route gated on a 256-bit token compared in constant time, `Host` and `Origin` pinned against DNS rebinding, bodies capped, no CORS headers, a strict nonce CSP on the page, and the whole server torn down the moment dictation ends, the tab closes, the panel closes, or five idle minutes pass.
- **Two approval gates, not one** — `navy.approvalMode` covers changes to *files*: every edit is a diff you approve, and every change is contained to the workspace, checkpointed for undo, and visible in git afterwards. `navy.commandApproval` covers *execution*: shell commands, test runs, dev servers, background processes, third-party MCP tool calls, and launching the `/playthrough` browser. Both default to `ask-always` and each has to be turned off on its own, because they are not the same decision — a file edit is bounded and reversible, whereas Navy cannot know what a command will do before it runs or take it back afterwards. Until 0.3.1 these were one setting, so switching off diff prompts also granted unattended command execution; if you had `auto-approve` set before upgrading, file edits stay automatic and commands go back to asking.
- **Opt-in sandboxing** (`navy.sandboxMode`) — a second, independent layer under the approval gate, and it never degrades quietly: whichever backend is selected, if it cannot proceed the command is refused rather than run unsandboxed, because a sandbox that switches itself off is worse than none. `docker` refuses to guess at a generic image if the project has no devcontainer/Dockerfile of its own, and targets the container rather than the host, so commands are written and run in POSIX `sh` even from Windows. `wsl` is that same container isolation through [WSL Containers](https://devblogs.microsoft.com/commandline/wsl-container-is-now-available-for-public-preview/) (`wslc`) — Microsoft's Linux-container runtime built into Windows — so Windows finally gets real container sandboxing **without Docker Desktop** (needs WSL 2.9.3+). `native` wraps the host's own shell instead — writes confined to the project and temp, reads of `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.netrc`, gcloud and docker credentials blocked — and it does **not** restrict the network, because blocking it would break `npm install` and every other command people actually want sandboxed. `~/.npmrc` and `~/.gitconfig` stay readable for the same reason.
- **The playthrough browser is contained** — `/playthrough` starts a real Chrome, so it is treated as execution, not as a page view. The launch goes through `navy.commandApproval` (the same gate as shell commands), asked once per browser rather than once per click, because a browser hands the model navigation plus arbitrary in-page JavaScript. Each run gets a fresh throwaway `--user-data-dir`, so it never reads your real cookies, sessions or history; Chrome's own OS sandbox is left **on** — Navy never passes `--no-sandbox` — and only `http(s)` URLs are reachable, so a page cannot talk the browser into opening `file://` or a privileged `chrome://` surface. The browser belongs to the chat that opened it and dies with it
- **Cross-provider failover is opt-in and narrow** — only ever triggers for a transient failure (rate limit, outage, network error), never for anything that would just fail again with the same account, and every attempt is announced in the chat before it runs since it can spend money on a different provider account.
- **check_syntax runs in isolation** — checkers execute outside the project directory with hardened interpreter flags, so verifying a file can't execute code from the repository being inspected.

---

## Settings

Open via **File → Preferences → Settings** and search for `navy`, or click the gear icon in the Navy sidebar.

| Setting | Default | Description |
|---|---|---|
| `navy.provider` | `ollama` | AI provider: ollama, lmstudio, openai, anthropic, deepseek, gemini, xai, zai, groq, openrouter, moonshot, qwen, minimax, mimo, deepinfra, opencode, opencode-go, custom |
| `navy.model` | *(empty)* | Model name to use; empty auto-selects the first available model for the chosen provider |
| `navy.host` | `http://localhost:11434` | Base URL for Ollama or LM Studio |
| `navy.ollamaMode` | `local` | Which Ollama to talk to. `local` uses the server at `navy.host` and needs Ollama installed; `cloud` uses ollama.com, which needs no install and runs models too large for most machines — but needs an API key, and your code leaves the machine |
| `navy.apiBase` | *(empty)* | API URL override for custom or self-hosted providers |
| `navy.providerFallbacks` | `[]` | Ordered backup providers to fall through to on a transient failure — see [Safety](#safety) |
| `navy.thinkingLevel` | `medium` | Reasoning effort: `fast`, `medium`, `high`, `xhigh` (Extra high) or `max`. The last two reach the deeper levels newer models have; a model without them uses its deepest, and Navy says which |
| `navy.temperature` | `0.2` | Sampling temperature (0 = deterministic, 2 = creative) |
| `navy.approvalMode` | `ask-always` | Files only. `ask-always` shows a diff before every write, delete or rename; `auto-approve` applies them immediately |
| `navy.commandApproval` | `ask-always` | Execution only. `ask-always` confirms every shell command, background process, MCP tool call and browser launch; `auto-approve` runs them unattended |
| `navy.modelPricing` | `{}` | Price models Navy doesn't know so the cost estimate covers them, e.g. `{"my-finetune": {"in": 1.5, "out": 6}}` — USD per 1M tokens, matched as a substring of the model id |
| `navy.sandboxMode` | `off` | `docker` (container, any OS), `wsl` ([WSL Containers](https://devblogs.microsoft.com/commandline/wsl-container-is-now-available-for-public-preview/) via `wslc` — container isolation on Windows with **no Docker Desktop**; needs WSL 2.9.3+), `native` (sandbox-exec / bubblewrap; macOS and Linux only), or `off`. See [Safety](#safety) |
| `navy.sandboxImage` | `` | Default container image for `docker`/`wsl` sandboxing, for **every** project that has no devcontainer/Dockerfile of its own (e.g. `node:20`) — set it in **User** settings once instead of per repo. A project's own config always wins; a workspace override still scopes it to one project |
| `navy.chromePath` | *(empty)* | Browser executable `/playthrough` drives. Empty auto-detects Chrome, then Edge, then Chromium in their standard locations |
| `navy.browserHeadless` | `false` | Run the `/playthrough` browser without a visible window. Off by default so you can watch it work; either way it uses a fresh throwaway profile |
| `navy.shell` | `auto` | Shell for `run_command`/`run_tests`/`run_project`, and the dialect Navy writes for: `auto`, `cmd`, `powershell`, `pwsh`, `sh`, `bash`. Ignored under a container sandbox (`docker`/`wsl`), which always targets `sh` |
| `navy.editFormat` | `search-replace` | `search-replace` for surgical edits; `whole-file` to rewrite the entire file |
| `navy.fileEditSoftCap` | `5` | Writes to the same file in one turn before Navy stops feeding back fresh diagnostics and nudges the model to wrap up |
| `navy.specialists` | `[]` | Specialist models the main model hands a sub-task to — each a category (e.g. `vision`, `audio`), a provider, and a model. Set them up in Settings → Specialists. When the main model can't do something itself (classically, it can't see an image but you've set a vision model), it consults the specialist and continues with the answer |
| `navy.changeSummary` | `false` | `true` adds a "2 files changed / Deleted / Commands" summary to the end of each reply. Off by default, since the diff and terminal cards already show every change; warnings about a claimed change that did not happen are shown either way |
| `navy.selfReview` | `off` | `on` shows the model the turn's whole diff once to review before a turn that edited files reports. Off by default: on the hard eval it cost about a quarter more tokens and passed no more tasks |
| `navy.escalationModel` | *(empty)* | A stronger model that takes over the rest of a turn once it is stuck (fixes that do not fix, one file edited five times, reasoning in circles). Announced in the chat. Empty: never switch |
| `navy.escalationProvider` | *(empty)* | The provider `navy.escalationModel` runs on. Empty: the same as `navy.provider` |
| `navy.fileEditHardCap` | `10` | Writes to the same file in one turn after which further writes to it are refused — the backstop against an edit loop |
| `navy.sandboxMode` | `off` | `off`, `docker`, `wsl` (Windows, no Docker Desktop) or `native` — see [Safety](#safety) |
| `navy.persistBackgroundProcesses` | `false` | Let `run_project`/`start_process` survive a window reload instead of being stopped |
| `navy.searchApiKey` | *(empty)* | Web search key: Tavily (`tvly-…`) or Brave. Empty = DuckDuckGo (free) |
| `navy.embeddingModel` | *(empty)* | Enables semantic search in `find_relevant_files`. **Sends file content to the configured provider** — see the setting's description before enabling on a private codebase |
| `navy.mcpServers` | `{}` | MCP tool servers, local (stdio) or remote (streamable HTTP) — Claude Desktop config format |
| `navy.inlineCompletions` | `false` | Enable ghost-text completions as you type |
| `navy.completionModel` | *(empty)* | Separate, faster model for inline completions only; empty reuses `navy.model` |
| `navy.codeLens` | `true` | Show "Ask Navy" buttons above functions in the editor |
| `navy.systemPrompt` | *(empty)* | Custom instructions appended after Navy's built-in tool-use rules (can't override them) |
| `navy.skills` | `auto` | `auto`, `off`, or an array of skill names. Every offered skill's description is in every request — a real cost on a small local model, capped against its context window |
| `navy.speechVoice` | *(empty)* | Voice used for Read Aloud. Empty picks the best one installed for your language — prefer the Settings panel's dropdown, which lists what this machine actually has |
| `navy.speechRate` | `1` | Read Aloud speed. Above ~1.3 most voices clip consonants, costing comprehension rather than saving time |
| `navy.autoCompactAt` | `50` | Percent of the context window at which a running turn's older steps are summarised so the turn can carry on — see Auto-compact above. `0` turns it off |
| `navy.turnCheckpointTokens` | `5000000` | Every this many tokens, a long turn pauses between steps and asks "Keep going?" — one click continues, and it spends nothing while it waits. `0` turns it off |
| `navy.goalAllowedHosts` | *registries* | Hosts a `/goal` may reach without asking. Anything else outside this machine waits for approval during a goal, even with commands auto-approved. `*.example.com` covers subdomains; defaults to GitHub, npm, PyPI and other source/package registries |
| `navy.goalTokenBudget` | `0` | Tokens one run of a `/goal` may spend before it pauses; Resume gives it the budget again. `0` means no limit. `--budget` on a goal overrides it |
| `navy.autoCompactMaxTokens` | `150000` | Auto-compact also runs past this many tokens, whatever the window, so a 1M-token model is not sent half a million tokens on every step. `0` means no limit beyond `navy.autoCompactAt` |
| `navy.contextWindow` | `0` *(max)* | The model's context window, in tokens. `0` follows whatever the model reports, so it tracks the model instead of being pinned to a number that goes stale the moment you switch. Lowering it is the fix for a local model that loads slowly or spills onto the CPU — for Ollama it is sent as `num_ctx`, so the KV cache shrinks with it. Hosted windows are fixed by the API, so there a smaller value only makes Navy treat the chat as full sooner |
| `navy.maxContextChars` | `12000` | Max characters of the active file/selection sent as context — unlike `navy.contextWindow`, this bounds what Navy attaches, not what the model can hold |
| `navy.projectRoot` | *(empty)* | Override the active project root (defaults to the first workspace folder) |

API keys are **not** stored in settings — they are stored in VS Code's encrypted secrets store (same as your GitHub token). Set them via the Navy sidebar's Settings panel.

---

## Commands & Keybindings

| Command | Shortcut (Win/Linux) | Shortcut (Mac) |
|---|---|---|
| Focus Chat | `Ctrl+Alt+N` | `Cmd+Alt+N` |
| Inline Edit Selection | `Ctrl+Alt+E` | `Cmd+Alt+E` |
| Undo Last Turn | `Ctrl+Alt+Z` | `Cmd+Alt+Z` |
| Redo | `Ctrl+Alt+Shift+Z` | `Cmd+Alt+Shift+Z` |
| Generate Commit Message | `Ctrl+Alt+G` | `Cmd+Alt+G` |
| Run Tests | `Ctrl+Alt+T` | `Cmd+Alt+T` |
| Clear Chat (Navy focused) | `Ctrl+Alt+K` | `Cmd+Alt+K` |
| Insert Last Reply | `Ctrl+Alt+I` | `Cmd+Alt+I` |

Also available and only reachable via the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P` → search **Navy**): Undo Last Edit, Generate PR Description, Ask About This Function, Explain Terminal Error, Export Conversation, Review Pull Request, **Test Provider Connection**, New Slash Command, Open Slash Commands Folder, Remove Projects from List.

**Test Provider Connection** is the one to reach for when something won't connect. It asks your configured provider for its model list through the same code a real request uses, and tells you which problem you have — wrong base URL, wrong key, right key for the wrong region, empty balance, rate limited, or nothing listening — instead of leaving you to guess. See [Troubleshooting](TROUBLESHOOTING.md).

---

## Privacy

- **Nothing of Navy's is kept in your project.** Chats and their undo history, memory, the embedding index, background-process logs, visual baselines and exports all live in your profile, at `~/.navy-coder/<project>-<hash>/`, so none of it can be committed, pushed, or copied into a build or a Docker image along with your code. The one exception is what you make to share with your team: project slash commands and skills, in the project's `.navy/commands/` and `.navy/skills/`. Projects from earlier versions, which kept everything in `<project>/.navy`, have it moved out the first time Navy opens them.
- Your code is sent to whichever AI provider you configure. With Ollama or LM Studio, everything stays local.
- API keys are stored in VS Code's OS keychain — never written to disk or sent anywhere except the configured provider.
- Semantic search (`navy.embeddingModel`) is opt-in and off by default; enabling it sends file content to your configured embedding provider — see that setting's description for exactly what's excluded.
- Navy has no telemetry. Diagnostic logging (failed background saves, provider errors) stays local to the "Navy Coder" output channel (View → Output) and is never sent anywhere.
- Dictation opens a page in your browser and your browser's speech recognition uploads the audio to its vendor's service (Google, for Chrome and Edge) — the same as dictating on any website. Navy receives only the text. The loopback server that carries it exists only while you are dictating: it binds `127.0.0.1` on an ephemeral port, requires a 256-bit token on every request, pins `Host` and `Origin` against DNS rebinding, and shuts down when you finish, close the tab, close the panel, or go idle for five minutes. Read-aloud uses your OS's own voice and sends nothing anywhere.

---

## Development

```
npm install
npm run check   # syntax
npm test        # 2,903 tests: extension host + webview, no network or API keys needed
npm run build
```

`npm run eval` drives the real agent loop against a real configured model in a temp repo and scores the result — a capability check, not a unit test; see `eval/README.md`.

`node test/check-provider-endpoints.js` confirms every shipped provider base URL is still live. It makes real network calls (with a deliberately invalid key, so no secrets are needed), which is why it isn't part of `npm test`; CI runs it weekly.

See **[CONTRIBUTING.md](CONTRIBUTING.md)** for the repo layout, the invariants that aren't negotiable, and the exact set of places to touch when adding a provider, a tool, or a setting. **[TROUBLESHOOTING.md](TROUBLESHOOTING.md)** covers connection problems, sandboxing, dictation and project folders.

---

## License

MIT — see [LICENSE](LICENSE)

### Third-party assets

Navy's interface icons are from **[Font Awesome Free](https://fontawesome.com)** 7.3.1, licensed **[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)**.

Only the ~38 icons the panel actually draws are bundled, as raw SVG paths in [`src/icons.js`](src/icons.js) — no webfont, no icon CSS, and nothing fetched at runtime, so the panel renders identically offline and in a workspace with no network. To change the set, see [`tools/build-icons.js`](tools/build-icons.js). No other third-party code ships in the extension.
