# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## Unreleased

### Changed

- **Reset time shows** now chooses the clock's hour cycle instead of following the locale: `clock` is replaced by `clock-12h` (`(resets at 5:01 PM)`, `↻5:01 PM`) and `clock-24h` (`(resets at 17:01)`, `↻17:01`), in `/claude-relay reset show` and in `/claude-relay settings`. The day period (`PM`, `p. m.`) and the weekday of a reset on another day still follow the locale; the pop-up messages are unchanged. A `"resetShow": "clock"` saved by 0.10.0 reads as `clock-24h`; `/claude-relay reset show clock` is no longer accepted and shows the usage text.

## 0.10.0

### Added

- The footer's reset countdowns no longer freeze between responses: about every 60 seconds the relay repaints the usage line from the last usage it saw, counting the reset times from the current time (percentages stay those of the last response). It repaints only when usage was seen and **Usage in status bar** is on (never the login line), stops at session shutdown and when the extension is reloaded (`/reload`, `/new`), and never keeps the process alive.
- `/claude-relay refresh` repaints the usage line now; with no usage seen yet it says so, and with the usage line off it says that instead. Listed in the command description, the usage text and the argument completions.
- Reset times in the footer can show the clock time instead of a countdown: `/claude-relay reset show clock` (or **Reset time shows** in `/claude-relay settings`, next to **Reset time format**) turns `(resets in 52m)` into `(resets at 17:01)` and `↻52m` into `↻17:01`; a reset on another day also shows the weekday (`Wed 09:00`). The reached-limit footer (`Claude limit reached · resets at 17:01`) and a warning's reset fallback follow it; the pop-up messages are unchanged. `countdown` is the default, so nothing changes unless you opt in. Saved as `status.resetShow` in `claude-relay-settings.json`; `/claude-relay reset` now names all three reset settings (`always, full, countdown`).
- Two optional keyboard shortcuts, unassigned by default: one repaints the footer's usage line (like `/claude-relay refresh`) and one shows the relay stats (the same text as `/claude-relay stats`: prompt cache, process starts, latency). Assign them without editing JSON from the new **Refresh shortcut** and **Stats shortcut** items of `/claude-relay settings`: Enter opens a screen that asks for the key combination and captures it with pi-tui's key parser (key releases are ignored; Esc cancels, Backspace or Delete clears). A valid key has `ctrl`, `alt` or `super` (with an optional `shift`) plus a key, or is `f1`-`f12`; anything else, or a key the other shortcut already uses, is refused with the reason and nothing changes. Saved as `shortcuts.refresh` / `shortcuts.stats` in `claude-relay-settings.json` and registered with `pi.registerShortcut` when the extension loads, so a change applies after `/reload`. Both never break a session.

### Changed

- `/claude-relay settings` now has type-to-search, like Pi's `/settings`: type to filter the items by label; enter/space changes a value and saves it at once, esc closes. The menu otherwise behaves as before.
- The `asterisk`, `star` and `keycap` status bar labels now draw as `✨`, `⭐` and `💠`. Their old glyphs (`✳️`, `✴️`, `*️⃣`) needed the U+FE0F variation selector to draw as emoji, and mobile terminals that ignore it showed plain text (`✴`). The new glyphs are emoji on their own, so they look the same everywhere; the label names and settings are unchanged.

## 0.9.0

### Added

- Hooks editor: `/claude-relay hooks edit`, and a **Hooks** item in `/claude-relay settings`, edit the quota-limit hooks from the TUI. Pick the event (shown with its variables), pick a hook or add one, edit its line in Pi's editor (prefilled; the title lists `{resetTime}`, `{resetIn}`, `{window}` and `{resetIso}` with examples), change its window or delete it. A save is written to `claude-relay-settings.json` (other keys are kept), applies at once with no restart, and shows what the hook would run. A save is applied to the hooks the file has at that moment, so a hook added to the file by hand (or by another Pi process) since Pi started is never dropped; editing or deleting a hook that is no longer in the file warns and changes nothing. An invalid line warns and changes nothing; a cancelled dialog changes nothing; without Pi's dialogs the command says to edit `hooks.quotaLimit` in the file by hand. See the README's **Hooks** section.

### Changed

- `/claude-relay hooks test` (and the editor's "saved" message) show a hook without `window` for both windows, as two lines (`quotaLimit (5h): …` and `quotaLimit (7d): …`), because it fires at both limits; before, only the `5h` line was shown.

## 0.8.0

### Added

- Hooks on relay events, opt-in (none by default): `"hooks": { "quotaLimit": [ { "window": "5h", "run": "/mox {resetTime} continue with the task" } ] }` in `claude-relay-settings.json` runs a Pi command once per reset when a usage limit is reached (not at the warning), when the Pi run settles. `window` (`5h` or `7d`) is optional; `run` must start with `/` and can use `{resetTime}`, `{resetIn}`, `{window}` and `{resetIso}`. The relay also emits `claude-relay:quota` on `pi.events` for other extensions.
- `/claude-relay hooks` lists the configured hooks and `/claude-relay hooks test` shows what each would run, without running anything. See the README's **Hooks** section.

## 0.7.0

### Changed

- `/claude-relay` with no arguments now shows the stats (the same full text as `/claude-relay stats`, in every mode) instead of opening the settings menu; the menu opens with `/claude-relay settings`, as `/compactor` and `/compactor settings` do. `stats` is now the first argument completion and the first item of the usage line, marked `stats (default)`.

## 0.6.0

### Added

- The `/claude-relay` settings menu has a **Cache keepalive** on/off item, the same switch as `/claude-relay keepalive on|off`; its description shows the ping interval and idle limit.
- `/claude-relay settings` opens the same menu as `/claude-relay` with no arguments and is the first argument completion, so the menu can be found from the autocomplete.

### Fixed

- `/claude-relay` with no arguments no longer falls back to the text output silently when the settings menu cannot open: a warning names the cause (`Claude relay settings menu unavailable (<reason>); showing text instead.`).

## 0.5.2

### Fixed

- `claude` no longer fails to start with `ENOENT: no such file or directory, mkdtemp` after the system temp folder is cleaned while Pi is running (common on Windows, where `TEMP` can point at a per-session subfolder that the cleanup deletes). The system prompt and MCP config files now live in a private `0700` directory under `<agent home>/claude-relay/launch/` (per space with pi-spaces) instead of the system temp folder; each directory is removed when its `claude` process ends, and one left behind by a crash is swept at the next start after seven days.

## 0.5.1

### Fixed

- `keepalive.intervalMinutes` accepts 1 to 59 (was 1 to 1440). An interval of an hour or more never pinged, because the one-hour prompt cache had already expired when the timer fired; such a value now falls back to the default of 55, like any other invalid value.

## 0.5.0

### Added

- Cache keepalive (off by default): `/claude-relay keepalive on` (or `"keepalive": { "enabled": true }` in `claude-relay-settings.json`, with `intervalMinutes`, default 55, and `maxIdleMinutes`, default 180, both from 1 to 1440) makes an idle Pi session ping a throwaway fork of its `claude` session (`--resume <id> --fork-session`, the session's exact launch arguments, one `Reply with exactly: ok` line) before Anthropic's one-hour prompt cache expires, so the next message still reads the cached prefix instead of rewriting it after a long pause. Pings stop after the idle cap, once the one-hour cache has already expired when a late timer fires (no ping is sent into a cold cache), while the quota is exhausted, and when the session closes; they never change the session's history, id or stats of real turns, and the fork's transcript is removed. Each ping costs one cache read plus a few tokens of your usage. `/claude-relay stats` gains a `cache keepalive pings` line (sent, skipped, failed, cache read and written) once a ping happened.

## 0.4.3

### Fixed

- An extension's own model call made under the session's id (a summarizer or a classifier, with its own system prompt and a history unrelated to the conversation) no longer replaces the session's `claude` process. Before, it restarted the process once for itself and once more when the conversation came back, rewriting the whole prompt cache twice. Such a request is now served by one alternate throwaway `claude` process per session, counted under **one-off requests**, while the conversation's process and its cache stay untouched. The alternate stays warm while later requests continue it and is replaced when one does not. A changed config that continues the conversation (tools added, model or effort switched) still restarts as before.

## 0.4.2

### Fixed

- A turn no longer fails with `Claude called a tool Pi did not offer: bash` because the model copied a tool's bare name from Pi's system prompt. The prompt `claude` reads now ends with one fixed note telling the model that Pi's tools are called `mcp__pi__<name>`.

### Added

- `PI_CLAUDE_RELAY_DEBUG_LOG` lines show `skippedCalls` when `claude` answered tool calls with names it does not know, and, for a failed turn, `error` with its message and a `trail` of the shapes of `claude`'s last 16 events (types and stop reasons only, never content).

## 0.4.1

### Fixed

- `/claude-relay stats` and the menu's **Stats** view show only the parts whose source is available: they no longer report latency timing as on when no timing source is wired, and the latency block still appears without the prompt-cache figures. With the relay fully set up the output is unchanged.

## 0.4.0

### Added

- The latency summary shows the model's generation speed: `output rate: 74 tok/s median, 52 slowest 10% (n=12)`. It is output tokens per second from the first generated token (thinking, text or tool call) to the end of the message, so it leaves out starting `claude`, the time to the first token and Pi's tool runs, which a rate over the whole request includes. Requests without output tokens or a generated token are left out.

### Changed

- `/claude-relay stats` now shows the latency summary below the prompt-cache figures while latency timing is on, and one line naming the switch while it is off. `/claude-relay timing` (no arguments, `on` or `off`) shows only the switch and the log file; it no longer prints the summary.
- The `/claude-relay` menu has one read-only **Stats** view in place of **Prompt-cache stats** and **Latency summary**.

## 0.3.1

### Added

- The debug log (`PI_CLAUDE_RELAY_DEBUG_LOG`) and the timing log name every config field behind a restart in a new `changed` field (`["system-prompt", "tools"]`). `reason` still names only the first, so a tool set change looked like a plain `system-prompt` restart: Pi lists the tools in the system prompt, and the system prompt is checked first. `/claude-relay stats` is unchanged.
- Four more **Status bar label** choices: `loop` (`🔁 5h 63% ↻52m · …`) and the emoji asterisks `asterisk` (`✳️ …`), `star` (`✴️ …`) and `keycap` (`*️⃣ …`), in the `/claude-relay` menu or `/claude-relay label [claude|relay|loop|asterisk|star|keycap]`. They are emoji, so they match emoji-prefixed status lines; most terminals draw them two columns wide.

### Removed

- The `spark` (`✻`) **Status bar label**. A saved `"label": "spark"` now reads as the default `claude`, and `/claude-relay label spark` shows the usage text.

## 0.3.0

### Added

- The footer status shows when each usage window resets: `Claude 5h 63% (resets in 52m) · 7d 74% (resets in 8h 12m)`. Before, the reset time appeared only for a warning or a reached limit. Two settings in the `/claude-relay` menu shape it. **Reset time in status bar** (`/claude-relay reset when always|near|never`) chooses when: `always` (default), only `near` a limit (Claude's warning state; just the window near its limit), or `never`. **Reset time format** (`/claude-relay reset format full|compact`) chooses how: `full` (default) or `compact` (`Claude 5h 63% ↻52m · 7d 74% ↻8h 12m`). Saved per Pi space as `status.resetWhen` and `status.resetFormat` in `claude-relay-settings.json`. A reached limit always shows its reset time. The reset times are recomputed from the current time whenever the footer is repainted.
- **Status bar label** in the `/claude-relay` menu or `/claude-relay label [claude|relay|spark]`: the usage line starts with `Claude` (default), the relay symbol `⎍` or the Claude spark `✻` (`⎍ 5h 63% ↻52m · 7d 74% ↻8h 12m`, `⎍ limit reached · …`). Saved per Pi space as `status.label`. The login line and the pop-ups are not affected.

## 0.2.1

No changes to the code: it is the same as 0.2.0.

### Changed

- README: a **Settings file** reference with the whole `claude-relay-settings.json`, every key with its default, the command that sets it and its effect, and how the file is written and read. The settings menu section now says the mouse wheel scrolls and a click selects, as in Pi's `/settings`.

## 0.2.0

### Added

- Setting to hide the Claude usage (`Claude 5h 48% · 7d 73%`) from the footer status: **Usage in status bar** in the `/claude-relay` menu or `/claude-relay status [on|off]` (on by default, saved per Pi space as `status.usage` in `claude-relay-settings.json`). Off shows the login line (`✓ Claude relay · subscription` / `API key`) instead, at once; on shows the last usage seen at once, or at the next response. The usage warning and limit pop-ups are not affected.
- `/claude-relay` with no arguments opens a settings menu in the style of Pi's `/settings`: the two usage pop-ups and latency timing as on/off toggles that are saved at once, plus read-only views of the prompt-cache stats and the latency summary. Without an interactive UI it prints the usage line as before; `notify`, `stats` and `timing` keep working as text commands. The menu loads `@earendil-works/pi-tui` lazily, so the package now declares it as an optional peer dependency.
- Opt-in latency timing: `/claude-relay timing [on|off]` (off by default, saved per Pi space as `timing` in `claude-relay-settings.json`). While on, each settled request appends one content-free JSON line (marks in ms: process start, first `claude` line, first thinking, first text or tool call, stop, settle, plus model, output tokens, stop reason and restart reason) to `claude-relay-timing.jsonl` next to the settings, written asynchronously after the request. `/claude-relay timing` shows the state and the median and p90 of the last 500 requests. Off costs one boolean check per request.

### Fixed

- An exhausted Claude usage window (the 5-hour or weekly limit) is no longer retried by Pi. The relay worded it `429 rate limit: …`, which Pi retries with a backoff of at most a minute, so every hit started `claude` again 7–9 times in under a minute for a limit that resets in hours. It is now worded `429 quota exceeded: …`, which Pi fails at once; transient rate limits keep the retryable `429 rate limit: …` wording. Only a `rejected` rate-limit event seen for the same request counts: one left over from an earlier request no longer marks a later, unrelated error.

## 0.1.5

### Fixed

- A Pi tool that runs longer than 5 minutes (a native review, a CI wait, a subagent) is no longer cut by `claude`. `claude` aborts an HTTP MCP call that sends no response or progress for 5 minutes (`sent no response or progress for 300s; aborting`) even with `MCP_TOOL_TIMEOUT` set, because that variable is only the wall-clock limit. The relay now sets a per-call `timeout` of 24 hours in its MCP config and `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT=0`, and drops an inherited `CLAUDE_AUTO_BACKGROUND_TASKS`.
- A Pi session no longer hangs forever after `claude` gives up on a tool call. Before, `claude` went on without the result: it answered the cut call with an error and ended its turn on its own. When Pi later delivered the result, it went to a call nobody waited for, and Pi waited for a reply that never came. Now the relay notices when `claude` stops waiting for a parked call: it closes the request, sends `notifications/cancelled`, or ends its turn while Pi still runs the tool. The relay then stops that `claude` at once, and the result restarts it with a transcript replay (restart reason `missing-tool-call`). A request already waiting on the call restarts within that same request, or fails with a message if part of its answer had already reached Pi.

## 0.1.4

### Fixed

- Background notices no longer restart `claude` and replay the whole conversation. Pi turns each extension notice into its own user message, and a finished subagent or background job usually adds two at once (a result and its wake-up notice). The relay continued the live session only for exactly one new user message, so every such notice started a new `claude` session with a flattened transcript: the prompt cache of the conversation was lost and the whole history was written to the cache again, often 250k–330k tokens per notice. Several user messages in a row, after a finished turn or after the tool results, are now sent to the live process together as one user line.

## 0.1.3

### Fixed

- A turn no longer fails with `Claude called a tool Pi did not offer: <name>` when the model calls a tool name that does not exist, such as a made-up `mcp__pi__notification`, a doubled prefix (`mcp__pi__mcp__pi__subagent_parent_message`) or a bare `Bash`. `claude` answers such a call itself with `No such tool available` and the model tries again, as it already did for an offered tool called by its bare name; the relay now drops the call and continues the turn. The call never reaches Pi. A turn drops at most 3 such calls; the 4th fails it with the same message, so a model stuck on a wrong name cannot loop. A renamed name that two offered tools share still fails the turn.

## 0.1.2

No changes to the package itself: its code is the same as 0.1.1.

### Changed

- First release staged by the release workflow through npm trusted publishing, so the package carries a provenance statement. 0.1.0 and 0.1.1 were published by hand, without one.

## 0.1.1

### Fixed

- A turn no longer fails with `Claude called a tool Pi did not offer: <name>` when Claude calls an offered Pi tool by its bare name (without the `mcp__pi__` prefix). `claude` answers that call itself with `No such tool available` and the model tries again; the relay now drops the call and continues the same turn with Claude's next message, adding up the usage of both. Names Pi did not offer still fail the turn.
- Pi tools whose name has characters outside letters, digits, `_` and `-` (for example `weird.name`) now work. `claude` renames them (`mcp__pi__weird_name`); the relay allowed and looked up the original name, so the call was denied or failed with `Claude called a tool Pi did not offer`. A renamed name that two offered tools share is not guessed and still fails the turn.

## 0.1.0

First release.

### Added

- Relay of Pi's built-in `anthropic` provider through the official `claude` CLI (stream-json). Models keep their normal ids; Pi's model catalog and auth are untouched.
- One long-lived `claude` process per Pi session, so several sessions and subagents run in parallel without sharing state. No orphan processes on session end or Pi exit.
- Per-space login: `claude` gets only the Anthropic credential Pi resolves for the current Pi space (OAuth token or API key) and keeps its state in `<agent home>/claude-relay`. The shared `~/.claude` login and inherited `ANTHROPIC_*`, `CLAUDE_CODE_*` and `CLAUDE_CONFIG_DIR` variables are never used. A space without an Anthropic login fails with a `/login` hint.
- Pi tools served to Claude through a per-session loopback MCP server with parked tool calls. Top-level `anyOf`/`oneOf`/`allOf` tool schemas are flattened into one object schema.
- Prompt-cache preservation:
  - Abort sends `claude` an `interrupt` instead of killing it; the next message continues on the same process.
  - A replaced process (credential refresh, effort, tool-set or model change, crash) resumes `claude`'s own session with `--resume`, keeping the cache and the structured history. A flattened transcript replay is the fallback for a diverged history (compaction, branch switch, edited history), a pending tool call, a changed system prompt, or a failed resume.
  - Pi's idle cache-warming requests are answered locally, and one-off requests (compaction, summaries) use a throwaway process that is closed when they finish.
- Thinking levels map to `claude --effort`; thinking blocks reach Pi with their summarized text (`--thinking-display summarized`).
- `/claude-relay stats`: turns, cache hit rate, `claude` process starts, restarts by reason, resumed restarts, cache-warm requests answered locally and one-off requests. `PI_CLAUDE_RELAY_DEBUG_LOG=<file>` appends one JSON line per turn (no prompt text, credentials or MCP URL).
- Cost per response computed from the reported tokens with Pi's own model rates (`calculateCost`), including 1 h cache writes, so Pi's cost footer and usage stats work.
- Footer status from session start with the relay and the space's login; Claude usage windows with a reset countdown, colored through Pi's theme (`warning` above 70 %, `error` above 90 %).
- Claude rate-limit events exposed as `anthropic-ratelimit-unified-*` response headers and notifications; limit errors are worded so Pi's retry logic recognizes them.
- `/claude-relay notify [warning|limit] [on|off]`: two independent switches for the usage pop-ups, saved per Pi space.
- Actionable errors when the `claude` CLI is missing or older than 2.1.330.
- `PI_CLAUDE_RELAY=off` to fall back to Pi's direct Anthropic streaming; `PI_CLAUDE_RELAY_CLAUDE_BIN` to choose the `claude` binary.

### Security

- The system prompt and the MCP config (with its secret URL) reach `claude` through `0600` files in a private temp directory, never through the command line.
- The loopback MCP server checks its path token in constant time, rejects foreign `Host` headers and any `Origin` header, caps request bodies, and never throws on malformed input.
- Tool calls for tools Pi did not offer are rejected; malformed `claude` output fails the turn instead of crashing Pi.
- The credential and the MCP URL are redacted from `claude` error text.
- A replayed transcript escapes its envelope, so tool output cannot pose as a user turn.
