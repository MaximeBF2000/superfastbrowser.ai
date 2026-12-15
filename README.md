# superfastbrowser ⚡ (`sfb`)

**Browser automation for AI agents that runs in seconds, not minutes.** It's a CLI plus a skill file that plugs into Claude Code, Codex, or any harness that can run shell commands. A local **decision model** (Perplexity Decider via Ollama) picks every click in ~100–300 ms. A small local LLM is called only when text has to be invented. The parent LLM is called only when the decision model is unsure.

```bash
$ sfb do "Accept cookies" "Add the Pulse Earbuds to the cart" "Go to the cart and proceed to checkout" \
         "Fill in the checkout form with express shipping, accept the terms and place the order" \
         --data full_name="Ada Lovelace" --data email=ada@example.com --data city=London --allow-risky
✓ DONE · 11 steps · 5.48s (decide 3.45s, write 0ms, browser 2.03s; 12 decisions)
```

The parent agent makes **one tool call** for that whole 11-action flow. Typical browser agents spend 2–5 s of LLM time *per action*.

## How it works

```
 parent agent (Claude Code / Codex / qwen4 in your harness)
        │  sfb do "goal" …   ·   sfb click 12   ·   sfb read
        ▼
 sfb CLI ── unix socket ──► warm daemon ("sfb on")
                              ├─ Chrome via Playwright (persistent profile, headless by default)
                              ├─ atomic DOM snapshot: indexed controls, shadow DOM, iframes, modals (~30 ms)
                              ├─ decision model  (Ollama /v1/systemone, kept resident)
                              ├─ writer LLM      (Ollama chat or any OpenAI-compatible API, kept resident)
                              └─ trajectory cache (replays successful runs with zero model calls)
```

**One step of `sfb do`:**

1. **Snapshot** (one `evaluate` per frame): every visible actionable element on the whole page, with role, accessible name, value or checked state, and context for repeated names ("View details" *in: Aero 13 Laptop*). An open modal restricts the list to the modal, and elements hidden under overlays are dropped.
2. **Candidates**: each element becomes one action-target pair (`click [12] link "View details" (Aero 13)`, `type into [2] searchbox…`, `choose an option in [11] select…`), plus `scroll`, `back`, `press Enter`, `done` and `stuck`. Pairs are pre-ranked by lexical relevance to the goal and capped at 50. Latency scales with token count, so off-screen elements only make the list when they match the goal; clicking scrolls to them.
3. **One decision request** asks, in a single forward pass:
   - *which action?* (choice over the pairs, with the full element table in the shared state);
   - *is the goal complete?* (yes/no);
   - *which known value to type?* (choice over `--data` and quoted strings, so no LLM is needed).
4. **Execute** through Playwright with actionability checks, falling back to a DOM click when something covers the element. Stale nodes are re-matched by role, name and context. Autocomplete fields get a fill plus one real keystroke.
5. **Settle**: wait until fetch/XHR is quiet and the DOM is quiet, with caps, so animated pages never block.
6. **Record what changed** ("message: 'Added to cart!'", "now on 'Checkout'", "checkbox 'Laptops' [checked]"). This history is what lets a classifier with no reasoning make good sequential decisions.

**Guards**: a toggle is never re-clicked right away. The same click 3× in a row is dropped. After 3 actions in a row with no effect the loop stops. Scrolling is capped. "Done" requires *both* the action choice and the completion check to agree. A/B tests showed that a high completion score alone fires too early, for example on "typed the message" before "sent it". Pay, buy, place order, delete and send are held behind `--allow-risky` (`needs_confirmation`).

**Escalation**: when the top action is below the confidence threshold, `sfb do` stops in ~0.5 s and returns `needs_help` with ranked candidates. The parent LLM, which is the smart one, picks (`sfb click 7`) and continues. You can optionally set `deciderFallbackModel` to a bigger decision model that gets asked first.

**Self-improving**: every successful `do` is saved as a parameterized trajectory keyed by site and goal. Running the same goal again replays it deterministically, matching elements by role and name and re-substituting `--data` values. It falls back to the model as soon as something doesn't match.

### Why this design (measured on an M5 Max, `pplx-decider-flash`, warm)

| | |
|---|---|
| one decision, 20 options | ~75 ms |
| one decision, 50 options + element table | ~250–350 ms |
| writer LLM (qwen3.5:4b) one field value | ~70 ms warm (6 s cold, hence `sfb on`) |
| snapshot of a 3,800-element Wikipedia page | ~30 ms |
| CLI round trip (node start + socket) | ~100 ms |

- Decision latency is ~linear in tokens (option labels included), and Ollama didn't reuse KV cache across requests. So a single request with short options and one shared state beats both speculative fan-out and sequential heads.
- A factored design (operation head + target heads, like Jev Ultrafast) scored **3/11** on the fixture benchmark: an operation head that can't weigh concrete targets drifts toward "scroll". Flat action-target pairs with the element table in the state scored 9/11 before any other fixes.
- Narrow sub-questions need a focused state. Picking a dropdown option with the full page state chose the right option at p=0.23; with just goal + field it was p=0.97. Questions in one request influence each other (they're read in sequence).

## Benchmark

Two suites, both checked against real app or page state, not against the agent's own claim:

**Fixture shop** (`node bench/run.ts`, the suite used while tuning): 11 tasks covering a cookie modal, search, filters, sort, cheapest in-stock item, quantity field, custom ARIA dropdown, an 11-step checkout, login, an iframe newsletter form, a shadow-DOM chat widget, and finding a policy page. **10–11/11 per run, median ~2.2 s per task** (33/33 over one 3× run). The intermittent miss: the checkout sometimes finishes a sub-goal late and picks standard shipping.

**Held-out real sites** (`node bench/run.ts --real`, not used for tuning): Wikipedia multi-hop search, Hacker News paging, GitHub tabs, Python docs, the-internet.herokuapp (dropdown, checkboxes, add elements), demoqa form, MDN search, TodoMVC. First exposure: **8/10** once 3 broken checks were fixed. After general fixes (accessible names for unlabeled checkboxes, skipping same-page `#anchor` links, always offering pagination links): **8/10**, with different misses. The remaining misses hand control back (`needs_help`), they don't fail silently. Live sites change, so expect drift.

**With a parent agent**: `examples/ollama-agent.ts` with `qwen4:35b-a3b` as the parent answered doc-lookup questions on docs.python.org and MDN correctly in 3 tool calls each. The browser time was 8–12 s; the rest was the parent model thinking.

## Install

Requirements: Node ≥ 22, [Ollama](https://ollama.com), and Google Chrome (or run `sfb install` to download Chromium).

```bash
git clone git@github.com:MaximeBF2000/superfastbrowser.ai.git superfastbrowser && cd superfastbrowser
npm install && npm run build && npm link      # puts `sfb` and `superfastbrowser` on PATH
sfb install                                   # pulls pplx-decider-flash + qwen3.5:4b (and Chromium if no Chrome)
sfb doctor                                    # checks everything
sfb on                                        # warm start (~8 s once); `sfb off` frees the RAM
```

Plug it into your agents:

```bash
sfb skill install --claude      # ~/.claude/skills/superfastbrowser/SKILL.md (Claude Code)
sfb skill install --codex       # ~/.codex/skills/superfastbrowser/SKILL.md (Codex)
sfb skill install --project     # ./.claude/skills/… for one repo
sfb skill                       # print it — paste into any custom harness's system prompt
```

`examples/ollama-agent.ts` is a complete ~100-line custom harness. A local Ollama parent model (e.g. `qwen4:35b-a3b-nvfp4`) gets one `sfb` tool, with the skill as its system prompt:

```bash
node examples/ollama-agent.ts "What's the top story on Hacker News and how many points does it have?"
```

## Use your Chrome sessions (fewer blocks, no re-login)

sfb runs your installed Google Chrome, not a test build. Its user agent and client hints are real (no `HeadlessChrome`), `navigator.webdriver` is off, and your language and timezone come through. Sites still see a fresh browser, though. To make them see *you*, import your sessions from Chrome:

```bash
sfb import chrome --list                                     # your Chrome profiles
sfb import chrome --domains github.com,linear.app            # only those sites (recommended)
sfb import chrome --chrome-profile "Work" --domains notion.so
sfb import chrome --from "/custom/Chrome/User Data"          # non-default install (or config chromeUserDataDir)
sfb status                                                   # confirms how many cookies Chrome could decrypt
```

This copies cookies (and with `--storage`, localStorage/IndexedDB) into a separate sfb profile named `chrome`, and makes it the default (`--no-use` to skip; `sfb config set profile default` to go back). Re-run it to refresh sessions. Works on macOS, Windows and Linux at Chrome's default locations.

What it never does:

- write to your Chrome profile (read-only snapshot, safe while Chrome is open; on Windows, quit Chrome first because it locks the file);
- copy saved passwords, autofill, payment methods or history;
- decrypt cookies itself. They stay encrypted, and only your own Google Chrome (the OS keychain/DPAPI key) can read them. So the imported profile always runs with your Chrome, and on your own machine and IP, like your normal browsing.

Scope it with `--domains`: the agent can act on every site you import, as you. Untrusted page content can try to steer agents, so import only the sites the task needs. When a site still shows a captcha or a login, `sfb do` returns `blocked`. Run `sfb on --headed` and solve it yourself in the window; sfb never solves captchas.

## HTTP basic auth

For staging/intranet sites behind the browser's basic-auth popup:

```bash
SFB_PW='…' sfb auth set https://staging.example.com --user alice --password-env SFB_PW   # or --password-stdin
sfb open https://staging.example.com            # or in one go: sfb open <url> --user alice --password-env SFB_PW
sfb auth list                                   # origins + users, never passwords
sfb auth remove https://staging.example.com     # or: sfb auth clear
```

- **Scoped:** credentials are sent as an `Authorization: Basic` header only to that exact origin, never to other sites, CDNs or third-party requests on the page. A bare host (`staging.example.com`) matches both http and https.
- **Not on disk by default:** they live in daemon memory until `sfb off`. `--save` keeps them in `~/.superfastbrowser/auth.json` (owner-only, 0600).
- **Not in logs:** passwords never appear in traces, logs, snapshots or `auth list`.
- **URL form:** `https://user:pass@host/…` URLs work too. The credentials are stripped from the URL, but the password stays in your shell history.
- **On failure:** a page that wants credentials, or rejects them, gives a clear `401` error rather than a broken page.

## CLI

```
sfb on [--headed] [--cdp <url>] [--profile <name>]  |  sfb off [--keep-models]  |  sfb status | doctor
sfb do "<goal>" ["<next goal>" …] [--url u] [--data k=v …] [--allow-risky] [--max-steps n] [--json]
sfb open <url> · snapshot [--all] · click|dblclick|hover <id|"desc"> · type <id|"desc"> "<text>" [--enter]
sfb select <id> "<option>" · check|uncheck <id> · press <Key> · scroll down|up|top|bottom · back|forward|reload
sfb read [--viewport] · ask "<question>" [--choices "a|b"] · find "<desc>" · extract "<what>" [--schema '{…}']
sfb screenshot [path] [--marks] · eval "<js>" · tabs · tab <n|new|close> · wait <ms|"text">
sfb auth set <origin> --user u --password-env VAR [--save] · auth list|remove <origin>|clear · open <url> --user u --password-env VAR
sfb import chrome [--domains a.com,b.com] [--chrome-profile <name>] [--from <dir>] [--storage] [--list]
sfb config get|set|unset <key> <value> · skill [install …] · trace [id]
global: --session <name> (parallel agents) · --json · -q (no snapshot)
```

## Configuration

`sfb config set <key> <value>` writes `~/.superfastbrowser/config.json`. You can also use env vars (`SFB_*`).

| key | default | |
|---|---|---|
| `deciderModel` | `pplx-decider-flash` | any Ollama model with the *decision* capability |
| `deciderFallbackModel` | *(off)* | e.g. `pplx-decider` (27B), asked only when Flash is unsure |
| `writerModel` | `qwen3.5:4b` | small LLM for field text and `extract`. `""` disables it (then `--data` values only) |
| `writerProvider` / `writerUrl` / `writerApiKey` | `ollama` | `openai` to use any OpenAI-compatible endpoint |
| `minConfidence` | `0.45` | below this (and without a clear lead) → `needs_help` |
| `maxOptions` | `50` | candidates per decision (latency ↔ coverage) |
| `headed` / `cdpUrl` / `profile` / `browser` | headless / – / `default` / `auto` | `browser`: `chrome`, `chromium`, `msedge` or a path |
| `chromeUserDataDir` | OS default | where `sfb import chrome` reads from (custom Chrome installs) |
| `block` | `[]` | e.g. `image,media,font` for even faster page loads |
| `cache` | `true` | trajectory replay |
| `idleTimeoutMin` | `30` | daemon exits after this much idle time |

## Development

```bash
npm run dev -- <args>        # run from TypeScript sources (node strips types)
npm test                     # offline browser tests (no models)
node bench/run.ts --repeat 3 # end-to-end benchmark (needs Ollama models)
sfb trace                    # per-step options, probabilities and timings of the last `do`
SFB_HOME=/tmp/sfb-dev sfb on # isolated profile/config/socket for experiments
```

The source is small: `cli.ts` (thin client), `daemon.ts` (commands), `browser.ts` (Playwright, settle, actions), `pagescripts.ts` (in-page snapshot and reader), `agent.ts` (the decision loop), `models.ts` (Ollama clients).

## Limits

- The decision model classifies; it doesn't reason. Vague goals ("find something good") end in `needs_help`. That's by design: hand them to the parent LLM and keep the sub-goals concrete.
- No CAPTCHA solving. Bot-protected sites may block headless mode: try `sfb on --headed` or `--cdp` with your own Chrome.
- Canvas-only apps aren't covered (no vision in the loop yet, although the decision model supports images).
