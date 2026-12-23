export interface ModelInfo {
  id: string;
  display_name: string;
  provider: 'anthropic' | 'ollama-local' | 'ollama-cloud';
}

// Fallback list when Anthropic API fetch fails.
// NOTE: On Coder workspaces, Claude Code is authenticated through the managed
// Coder/OAuth gateway, so there is usually no `~/.claude/.credentials` apiKey or
// $ANTHROPIC_API_KEY for the live /v1/models fetch to use — meaning this list is
// effectively the source of truth. Keep it current as new models ship.
// Ordered newest-first so the latest model surfaces at the top of the dropdown.
// Source: https://platform.claude.com/docs/en/about-claude/models/overview
// (last synced 2026-12-23: Opus 5.6 / Sonnet 5.6 released 2026-12-21). Retired
// models are left out; limited-access Mythos models are omitted on purpose.
export const FALLBACK_ANTHROPIC: readonly ModelInfo[] = [
  { id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6', provider: 'anthropic' },
  { id: 'claude-sonnet-5-6', display_name: 'Claude Sonnet 5.6', provider: 'anthropic' },
  { id: 'claude-fable-5-2', display_name: 'Claude Fable 5.2', provider: 'anthropic' },
  { id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5', provider: 'anthropic' },
  { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', provider: 'anthropic' },
  { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', provider: 'anthropic' },
  { id: 'claude-fable-5-1', display_name: 'Claude Fable 5.1', provider: 'anthropic' },
  { id: 'claude-sonnet-5', display_name: 'Claude Sonnet 5', provider: 'anthropic' },
  { id: 'claude-opus-5', display_name: 'Claude Opus 5', provider: 'anthropic' },
  { id: 'claude-fable-5', display_name: 'Claude Fable 5', provider: 'anthropic' },
  { id: 'claude-opus-4-8', display_name: 'Claude Opus 4.8', provider: 'anthropic' },
  { id: 'claude-opus-4-7', display_name: 'Claude Opus 4.7', provider: 'anthropic' },
  { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6', provider: 'anthropic' },
  { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6', provider: 'anthropic' },
  { id: 'claude-opus-4-5', display_name: 'Claude Opus 4.5', provider: 'anthropic' },
  { id: 'claude-haiku-4-5-20251001', display_name: 'Claude Haiku 4.5', provider: 'anthropic' },
];
