import { Verdict } from '@prisma/client';
import { Finding } from '../common/finding.schema';
import { FixValidation } from './fix-validation';

export interface CommitFixResult {
  commitUrl: string;
  pullRequestUrl?: string;
  /** True when this commit opened a brand-new PR/MR (repo scan); false when it landed on an already-open one. */
  created: boolean;
}

export interface RecheckFixResult {
  before: { verdict: Verdict | null; findingsCount: number };
  after: { verdict: Verdict; findings: Finding[] };
  /** True once the file has 0 findings, or the new verdict is a clean pass. */
  resolved: boolean;
}

export interface AiFixResult {
  /** The model's root-cause analysis and self-check, elicited before fixedCode to improve fix quality — not primarily meant for display, but returned in case a client wants to show it. */
  reasoning: string;
  /** The full file content with the targeted finding fixed — replaces the editor's content wholesale. */
  fixedCode: string;
  /** 1-2 sentence summary of what changed, shown to the user before they commit. */
  explanation: string;
  /** Automatic checks run on fixedCode before it is shown: see fix-validation.ts. */
  validation: FixValidation;
}
