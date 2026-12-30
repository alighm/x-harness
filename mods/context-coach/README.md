# context-coach (Claude Code mod)

> **Claude Code only.** Uses Claude Code's plugin mod API (`AbovePrompt` UI band, `ui.toast`, `session.measure`, `turn.step`). Not supported in Antigravity, Codex, OpenCode, or Cursor.

Warns you once when a session crosses your **yellow (200K)** and **red (300K)** context-window tiers — showing a toast, attaching a prompt note so Claude raises it at a natural break, and rendering an above-prompt band with a one-key `h` (`/handoff`) button and `d` (dismiss). Also provides `/context-coach` to inspect what is consuming the context window.

## Shared thresholds with `x-harness statusline`

Both `context-coach` and `x-harness statusline` read the same configuration in priority order:

1. Env vars: `X_HARNESS_CONTEXT_YELLOW` and `X_HARNESS_CONTEXT_RED`
2. Config file: `~/.config/x-harness/config.json` (respects `XDG_CONFIG_HOME`):
   ```json
   {
     "context": {
       "yellow": 200000,
       "red": 300000
     }
   }
   ```
3. Defaults: `200000` (yellow) and `300000` (red)

## Auto handoff (off by default)

Set a percentage, and a session that reaches it replaces itself:

```json
{ "context": { "autoHandoffPercent": 68 } }
```

in `~/.config/x-harness/config.json`, or `X_HARNESS_CONTEXT_AUTO_HANDOFF=68` for one session (`0` turns it off for that session).

1. Past the line, Claude is asked to finish the step in hand, start nothing new, and write `/handoff`.
2. Once the turn has ended and no background agent is running, the conversation is cleared (`/clear`). The `SessionStart` hook that `x-harness init` installs loads the handoff.
3. The fresh session is told to carry on from the handoff's first next step, and the cycle repeats at the next crossing.

It is the same Claude Code process and tab with a new session: model, permission mode, background shells and a half-typed prompt stay. The old conversation is still in `/resume`.

- **The percentage** is of the window `/context` shows, so it is always reached before auto-compact if you stay under about 90.
- **Esc** while a handoff is being written calls it off until the context shrinks.
- **A session that starts above the line** is left alone, so two sessions can't swap forever.
- **A handoff is not approval:** the fresh session still asks where the handoff says you have to decide.

## Install

```bash
claude plugin marketplace add dupe-com/x-harness
claude plugin install context-coach@x-harness --scope user
```

To make the one-key `Hand off` button work, make sure `/handoff` is installed via `x-harness init`.

## Verify

1. Restart Claude Code and run `/context-coach` — it prints the current context usage, zone (`green`/`yellow`/`red`), and top categories.
2. With auto handoff on, the same command also prints `Auto handoff at 68% (272K of 400K).`
3. When a session crosses 200K tokens, a yellow toast and above-prompt band appear; pressing `h` runs `/handoff`.

## Remove

```bash
claude plugin uninstall context-coach@x-harness
```
