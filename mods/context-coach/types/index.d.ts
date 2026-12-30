export type ContextTier = 'green' | 'yellow' | 'red'

/** `off` until a reading below the line arms it; `asking` until the request reaches Claude. */
export type AutoHandoff = 'off' | 'armed' | 'asking' | 'asked'

declare module 'claude-code' {
  interface PluginState {
    'context-coach': {
      tier: ContextTier
      tokens: number
      dismissed: ContextTier | null
      pendingNote: string | null
      lastTools: string[]
      handoffReady: boolean
      auto: AutoHandoff
      /** The handoff written on request: the swap happens at the next idle. */
      swapTo: string | null
    }
  }
}
