/**
 * Why a developer pushed back on a finding. Recorded with the feedback so
 * each report can be reviewed and turned into a benchmark case or a rule
 * fix, rather than only counted.
 */
export const FEEDBACK_REASONS = [
  // The issue doesn't exist: the code was misread.
  'false_positive',
  // Possibly real, but not something this change introduced or touched.
  'not_relevant',
  // Real, but less serious than reported.
  'wrong_severity',
  // The finding is right but the suggested fix is wrong (doesn't compile, breaks behaviour).
  'invalid_fix',
  // Real, and the team accepts the risk.
  'accepted_risk',
  'other',
] as const;
export type FeedbackReason = (typeof FEEDBACK_REASONS)[number];

/**
 * Reasons that say the finding itself is real. They don't count towards
 * learning to skip that kind of finding: a wrong severity or a bad fix
 * calls for a better finding, not for silence.
 */
export const FINDING_STILL_VALID: ReadonlySet<string> = new Set<FeedbackReason>(['wrong_severity', 'invalid_fix']);

export const MAX_FEEDBACK_COMMENT = 1000;

/** What the finding said when it was judged, kept with the feedback (no file contents beyond the finding's own evidence). */
export interface FeedbackContext {
  line?: number | null;
  endLine?: number | null;
  severity?: string;
  confidence?: number;
  verification?: string;
  evidence?: string | null;
  description?: string;
  /** The PR's head commit or scan it came from, when known. */
  ref?: string;
}
