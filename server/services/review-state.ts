/**
 * What CPM has to remember about a review that is under way, in the database, so
 * that a restarted CPM can carry on with it (see recoverReview in claude.ts).
 *
 * One `review_runs` row per OPEN reviewer turn. It is written when the turn opens,
 * again just before each reviewer process starts (a review can take several: the
 * review itself, a wrap-up, a repair round), and it goes when the turn is completed
 * (completeTaskTurn). So the row always describes the last process that was
 * started, with everything that was known at that moment; what happened after it
 * can be derived again from that process's output file.
 */

import { getDb } from '../db/index.js';
import type { ReviewDiff, ToolCall } from './review-coverage.js';
import type { ReviewDecision } from './review-verdict.js';
import type { ReviewMode, VerifiedIssue } from './review-proof.js';
import type { TestProfile } from './test-runners.js';

/** What a reviewer process is doing: the review itself, the one-shot "emit your verdict" recovery, or the proof-repair round. */
export type ReviewerPhase = 'review' | 'wrap_up' | 'repair';

/** Per-turn review state that outlives a single reviewer process. */
export interface ReviewContext {
  mode: ReviewMode;
  profile: TestProfile | null;
  /** Output of the run(s) before a wrap-up resume, which holds the PROOF_FILE blocks. */
  priorText?: string;
  /** While a repair round is out: what was verified so far. */
  pending?: { decision: ReviewDecision; verified: VerifiedIssue[] };
  /** What the reviewer was shown, and what the harness left out (see review-coverage.ts). */
  diff?: ReviewDiff;
  /** The reviewer's turn cap for this review (raised for omitted files). */
  turnCap?: number;
  /** Tool calls from every process of this review — the evidence coverage is checked against. */
  toolCalls?: ToolCall[];
  /** The turn cap cut the reviewer off at some point in this review. */
  cutOff?: boolean;
  /** A "review remaining files" run: it covers only part of the change. */
  scoped?: boolean;
  /** Opinion mode only: why no tests back this review (no runner detected, …). */
  notTestVerified?: string;
}

/** One reviewer process. Its id labels the output and exit files, so leftovers of another run are never read as its own. */
export interface ReviewerRun {
  id: string;
  phase: ReviewerPhase;
  startedAt: string;
  /** How many of its `result` events have had their token usage added to the task. */
  resultsCounted: number;
}

export interface ReviewState {
  /** The user asked for this review (see manualReviews in claude.ts). */
  manual?: boolean;
  remainingFiles?: string[];
  /** How often this review was started over because it could not be picked up. */
  startedOver: number;
  /** The last reviewer process started, and the context it was started with. Absent while the review is being prepared. */
  run?: ReviewerRun;
  ctx?: ReviewContext;
  /** Proof tests the harness has written into the worktree, and for which run. */
  proofFiles: Array<{ run: string; path: string }>;
}

export function getReviewState(turnId: string): ReviewState | null {
  const row = getDb().prepare('SELECT state FROM review_runs WHERE turn_id = ?').get(turnId) as { state: string } | undefined;
  if (!row) return null;
  try { return JSON.parse(row.state) as ReviewState; } catch { return null; }
}

export function saveReviewState(turnId: string, state: ReviewState): void {
  getDb().prepare(
    `INSERT INTO review_runs (turn_id, state, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(turn_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
  ).run(turnId, JSON.stringify(state), new Date().toISOString());
}

/** Change part of an open review's state. Does nothing once the review is over. */
export function updateReviewState(turnId: string, change: (state: ReviewState) => void): void {
  const state = getReviewState(turnId);
  if (!state) return;
  change(state);
  saveReviewState(turnId, state);
}
