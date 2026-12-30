// Context coach (Claude Code only): when the context window crosses your yellow or red tier,
// say so once (a toast, plus a note riding on the next prompt so Claude raises it)
// and keep a band above the prompt with a one-key /handoff until it is dismissed or the context shrinks.
// Thresholds share the same setting as `x-harness statusline` (`src/context-tiers.mjs`):
//   1. X_HARNESS_CONTEXT_YELLOW / X_HARNESS_CONTEXT_RED env vars
//   2. ~/.config/x-harness/config.json  ({ "context": { "yellow": 200000, "red": 300000 } })
//   3. Defaults: 200_000 (yellow), 300_000 (red)
// Auto handoff, off unless set (X_HARNESS_CONTEXT_AUTO_HANDOFF, or `context.autoHandoffPercent`
// in the same file): at that share of the window Claude is asked to write its handoff, then the
// conversation is cleared and a fresh one continues from it.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AutoHandoff, ContextTier } from '../types'

const DEFAULT_YELLOW_AT = 200_000
const DEFAULT_RED_AT = 300_000
const BIG_GRAB_AT = 20_000

let YELLOW_AT = DEFAULT_YELLOW_AT
let RED_AT = DEFAULT_RED_AT
let AUTO_AT: number | null = null

function positiveInt(value: unknown): number | null {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null
}

async function refreshSharedThresholds($: Host): Promise<void> {
  try {
    const [envYellow, envRed, envAuto, xdg, home] = await Promise.all([
      $.env.get('X_HARNESS_CONTEXT_YELLOW').catch(() => undefined),
      $.env.get('X_HARNESS_CONTEXT_RED').catch(() => undefined),
      $.env.get('X_HARNESS_CONTEXT_AUTO_HANDOFF').catch(() => undefined),
      $.env.get('XDG_CONFIG_HOME').catch(() => undefined),
      $.env.get('HOME').catch(() => undefined),
    ])

    let fileYellow: number | null = null
    let fileRed: number | null = null
    let fileAuto: unknown
    if (xdg || home) {
      const base = (xdg || `${home}/.config`).replace(/\/+$/, '')
      const raw = await $.fs.read(`${base}/x-harness/config.json`).then(String, () => '')
      if (raw) {
        try {
          const parsed = JSON.parse(raw)
          fileYellow = positiveInt(parsed?.context?.yellow)
          fileRed = positiveInt(parsed?.context?.red)
          fileAuto = parsed?.context?.autoHandoffPercent
        } catch {
          // Ignore malformed config
        }
      }
    }

    const yellow = positiveInt(envYellow) ?? fileYellow ?? DEFAULT_YELLOW_AT
    const rawRed = positiveInt(envRed) ?? fileRed ?? DEFAULT_RED_AT
    YELLOW_AT = yellow
    RED_AT = rawRed > yellow ? rawRed : Math.max(yellow + 50_000, DEFAULT_RED_AT)
    // An env value of 0 turns off what the file turns on, for one session.
    const percent = positiveInt(envAuto ?? fileAuto)
    AUTO_AT = percent !== null && percent < 100 ? percent : null
  } catch {
    // Keep defaults if host API is unavailable
  }
}

// Prompts a person sent, here or from their phone or an SDK host: the note rides on
// the next one so Claude raises it with them, not inside some background turn.
const PERSON = new Set(['composer', 'bridge', 'sdk'])

// Where /handoff writes: handoff-path.sh prints <root>/<slug>.<hash>/latest.md, with a
// 12-hex hash. CLAUDE_HANDOFF_DIR can move the root anywhere, so match the tail only.
const HANDOFF_FILE = /\.[0-9a-f]{12}\/latest\.md$/

const RANK: Record<ContextTier, number> = { green: 0, yellow: 1, red: 2 }

const tier = atom({ plugin: 'context-coach', key: 'tier' } as const, 'green' as ContextTier)
const tokens = atom({ plugin: 'context-coach', key: 'tokens' } as const, 0)
const dismissed = atom({ plugin: 'context-coach', key: 'dismissed' } as const, null as ContextTier | null)
const pendingNote = atom({ plugin: 'context-coach', key: 'pendingNote' } as const, null as string | null)
const lastTools = atom({ plugin: 'context-coach', key: 'lastTools' } as const, [] as string[])
const handoffReady = atom({ plugin: 'context-coach', key: 'handoffReady' } as const, false)
const auto = atom({ plugin: 'context-coach', key: 'auto' } as const, 'off' as AutoHandoff)
const swapTo = atom({ plugin: 'context-coach', key: 'swapTo' } as const, null as string | null)

export function tierFor(n: number): ContextTier {
  if (n >= RED_AT) return 'red'
  if (n >= YELLOW_AT) return 'yellow'
  return 'green'
}

export function short(n: number): string {
  return n >= 1000 ? `${Math.round(n / 1000)}K` : String(n)
}

function noteFor(next: ContextTier, n: number): string {
  const yellowLabel = short(YELLOW_AT)
  const redLabel = short(RED_AT)
  if (next === 'red') {
    return `[context-coach] This session's context just reached ~${short(n)} tokens, the team's red tier (${redLabel}+), where answer quality is degraded. Tell the user now. Finish what this message asks, then run /handoff so the handoff document is drafted and ready. Do not run /clear; the user does that.`
  }
  return `[context-coach] This session's context just reached ~${short(n)} tokens, the team's yellow tier (${yellowLabel}–${redLabel}), where answer quality starts to slip. At the next natural break, tell the user and suggest finishing the current chunk, then running /handoff.`
}

function distance(n: number): string {
  if (n >= RED_AT) return `${short(n - RED_AT)} past the ${short(RED_AT)} red line`
  if (n >= YELLOW_AT) return `${short(RED_AT - n)} to go before the ${short(RED_AT)} red line`
  return `${short(YELLOW_AT - n)} to go before the ${short(YELLOW_AT)} yellow line`
}

type Host = EngineInterface

function askFor(percent: number): string {
  return `[context-coach] Auto handoff: this session has used ${percent}% of its context window, and the limit set is ${AUTO_AT}%. Finish the step in hand and start nothing new. Wait for background agents that are still running, or record in the handoff what they were doing. Then run /handoff and write the file it names with the Write tool, as the last thing you do this turn. If you need something from the user, put the question in the handoff and the next session will ask it. Do not run /clear and do not start or close any session or pane, whatever other instructions say about restarting: once you stop, this conversation is cleared and a fresh one continues from the handoff.`
}

function continueFrom(path: string): string {
  return `[context-coach] The previous session reached its context limit and handed its work to you. Its handoff is ${path}: read it if it is not already above. Carry on from its first next step without waiting for the user. It records state, not approval: where it says the user has to decide or approve something, ask and stop. If nothing is left to do, say so and stop.`
}

/** The auto handoff line in tokens. Measured on the window /context shows, which compaction fills
 *  first: a share of the model's full window can sit past the point where compaction runs. */
async function autoLine($: Host): Promise<{ at: number; window: number } | null> {
  if (AUTO_AT === null) return null
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const window = context.breakdown?.rawMaxTokens ?? context.window
  return { at: Math.round((window * AUTO_AT) / 100), window }
}

async function observeAuto($: Host, n: number): Promise<void> {
  const state = await read($, auto)
  if (AUTO_AT === null || state === 'asking' || state === 'asked') return
  const line = await autoLine($)
  if (!line) return
  if (n < line.at) {
    await update($, auto, () => 'armed')
    return
  }
  // Never seen below the line, so a fresh session could start above it too, and swap forever.
  if (state !== 'armed') return

  await update($, auto, () => 'asking')
  $.ui.toast(`Context passed ${AUTO_AT}%: handing off to a fresh session (Esc cancels)`)
  // Not awaited: it enters after this step's tool calls, or starts the next turn.
  void $.prompt.submit({ text: askFor(Math.round((n / line.window) * 100)), wait: false }).then(
    sent => update($, auto, () => (sent.drop === undefined ? 'asked' : 'armed')),
    () => update($, auto, () => 'armed'),
  )
}

async function takeOver($: Host, path: string): Promise<void> {
  try {
    // /clear rather than $.session.load({}): the command queues until the session has settled.
    await $.command.run({ command: 'clear' })
    await $.prompt.submit({ text: continueFrom(path) })
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    $.ui.toast(`Handoff written, but the fresh session did not start (${why}). Run /clear, then say "continue".`)
  }
}

async function observe($: Host, n: number): Promise<void> {
  const before = await read($, tier)
  const now = tierFor(n)
  await update($, tokens, () => n)
  await update($, tier, () => now)

  if (RANK[now] < RANK[before]) {
    // Compacted or handed off: re-arm so the next crossing warns again.
    await update($, dismissed, () => null)
    await update($, pendingNote, () => null)
    await update($, handoffReady, () => false)
  } else if (RANK[now] > RANK[before]) {
    $.ui.toast(`Context passed ${short(now === 'red' ? RED_AT : YELLOW_AT)}: ${now} zone`)
    await update($, pendingNote, () => noteFor(now, n))
  }
  await observeAuto($, n)
}

async function contextReport($: Host): Promise<string> {
  const { context } = await $.session.usage({ breakdown: 'summary' })
  const n = context.tokens
  if (n === undefined) return 'No context size measured yet: it shows after Claude first answers.'

  const pct = context.percent ?? Math.round((n / context.window) * 100)
  const lines = [
    `Context: ${short(n)} of ${short(context.window)} (${pct}%), ${tierFor(n)} zone, ${distance(n)}.`,
  ]
  const line = await autoLine($)
  if (line) lines.push(`Auto handoff at ${AUTO_AT}% (${short(line.at)} of ${short(line.window)}).`)

  const used = (context.breakdown?.categories ?? [])
    .filter(c => c.kind === 'used' && c.tokens > 0)
    .sort((a, b) => b.tokens - a.tokens)
  if (used.length === 0) {
    lines.push('No breakdown by category is available right now.')
    return lines.join('\n')
  }

  lines.push('What is using it, largest first:')
  const shown = used.slice(0, 6)
  const width = Math.max(...shown.map(c => c.name.length))
  for (const c of shown) lines.push(`  ${c.name.padEnd(width)}  ${short(c.tokens).padStart(5)}`)
  // `kind` cannot tell the conversation from fixed setup, so this leans on /context's
  // row name: everything used but Messages is loaded before the first prompt.
  if (!/^messages$/i.test(used[0].name)) {
    lines.push(`${used[0].name} is the biggest, and it is loaded before you type anything.`)
  }
  return lines.join('\n')
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await refreshSharedThresholds($)
    await $.command.register({
      name: 'context-coach',
      description: 'Show what is using the context window',
    })
    return next(e)
  })

  on('command.run', { command: 'context-coach' }, async $ => ({ text: await contextReport($) }))

  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    const n = e.context.tokens
    if (e.changed.includes('context') && n !== undefined) await observe($, n)
    return result
  })

  // session.measure only fires when a turn ends, so a long turn would leave the band
  // showing the previous turn's figure. Each main-thread model call reports its own size.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    const u = result.usage
    if (e.agentId === undefined && u) {
      const n = u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens + u.output_tokens
      const prev = await read($, tokens)
      // This step's growth is mostly the previous step's tool results coming back.
      const blamed = await read($, lastTools)
      if (prev > 0 && n - prev >= BIG_GRAB_AT) {
        const who = blamed.length > 0 ? ` (${blamed.join(', ')})` : ''
        $.ui.toast(`That step added ~${short(n - prev)} tokens${who} — a subagent would keep output like that out of this session.`)
      }
      await update($, lastTools, () => [...new Set(result.toolUses.map(t => t.name))].slice(0, 2))
      await observe($, n)
    }
    return result
  })

  // /handoff writes its document with the Write tool to the path handoff-path.sh prints.
  // Only a write that went through counts; a denied or failed one leaves nothing to pick up.
  on('tool.call', { tool: 'Write' }, async ($, e, next) => {
    const result = await next(e)
    if (HANDOFF_FILE.test(e.file_path) && result.deny === undefined && result.isError !== true) {
      await update($, handoffReady, () => true)
      const state = await read($, auto)
      if (state === 'asking' || state === 'asked') await update($, swapTo, () => e.file_path)
      // Pressing Hand off folded the band; bring it back to say what to do next.
      await update($, dismissed, () => null)
    }
    return result
  })

  // Idle means no turn and no background agent is running, so nothing is cut off by the swap.
  on('session.state', { status: 'idle' }, async ($, e, next) => {
    const path = await read($, swapTo)
    if (path !== null) {
      await update($, swapTo, () => null)
      void takeOver($, path)
    } else if ((await read($, auto)) === 'asked') {
      // The turn ended with no handoff: ask again on the next one.
      await update($, auto, () => 'armed')
    }
    return next(e)
  })

  // Esc during a handoff calls it off until the context shrinks.
  on('session.stop', async ($, e, next) => {
    const state = await read($, auto)
    if (state === 'asking' || state === 'asked') {
      await update($, auto, () => 'off')
      await update($, swapTo, () => null)
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (PERSON.has(e.origin.kind) && (await read($, swapTo)) !== null) {
      // The person said more after the handoff was written: it is out of date, so ask for a new one.
      await update($, swapTo, () => null)
      await update($, auto, () => 'armed')
    }
    const note = await read($, pendingNote)
    if (!note || !PERSON.has(e.origin.kind)) return next(e)
    await update($, pendingNote, () => null)
    return next({ ...e, context: [...(e.context ?? []), note] })
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') {
      await update($, tier, () => 'green')
      await update($, tokens, () => 0)
      await update($, dismissed, () => null)
      await update($, pendingNote, () => null)
      await update($, lastTools, () => [])
      await update($, handoffReady, () => false)
      await update($, auto, () => 'off')
      await update($, swapTo, () => null)
    }
    return next(e)
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const now = await read($, tier)
    if (now === 'green' || (await read($, dismissed)) === now) return next(e)

    const n = await read($, tokens)
    const isReady = await read($, handoffReady)
    const isWide = e.props.bodyColumns >= 70
    const { Box, Text, Button } = $.ui.resolve(e)

    const handOff = async () => {
      const commands = await $.command.list()
      const handoff = commands.find(c => c.name === 'handoff' || c.name.endsWith(':handoff'))
      if (!handoff) {
        // Keep the band up: nothing happened, and it is the only nudge left at red.
        $.ui.toast('/handoff is not installed: run `x-harness init`')
        return
      }
      await $.command.run({ command: handoff.name })
      // The skill's own write may land before run() returns; keep its "drafted" band up.
      if (!(await read($, handoffReady))) await update($, dismissed, () => now)
    }

    const mark = now === 'red' ? '●' : '◐'
    const advice = isReady
      ? ' Handoff drafted — run /clear to continue fresh.'
      : isWide
        ? now === 'red'
          ? ' Quality drops from here. Hand off now.'
          : ' Finish this chunk, then hand off.'
        : ''
    const headline = `${mark} Context ${short(n)}: ${now} zone.${advice}`

    return (
      <Box flexDirection="row" paddingX={1} gap={1}>
        <Text color={now === 'red' ? 'red' : 'yellow'} bold>
          {headline}
        </Text>
        {!isReady && <Button key="handoff" label="Hand off" hotkey="h" variant="primary" onPress={handOff} />}
        <Button key="dismiss" label="Dismiss" hotkey="d" onPress={() => update($, dismissed, () => now)} />
      </Box>
    )
  })
}
