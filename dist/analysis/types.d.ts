import { LineRange } from '../common/diff-ranges';
export interface ScannedFile {
    path: string;
    content: string;
    changedRanges?: LineRange[];
    addedLines?: number[];
    relatedContext?: string;
}
export interface DependencyGraphResult {
    graph: Record<string, string[]>;
    circular: string[][];
}
export interface DuplicateGroup {
    linesOfCode: number;
    occurrences: {
        path: string;
        startLine: number;
        endLine: number;
    }[];
}
export interface SecretFinding {
    path: string;
    line: number;
    rule: string;
    snippet: string;
    fingerprint?: string;
}
export interface ContributorStat {
    author: string;
    email?: string;
    commits: number;
    additions: number;
    deletions: number;
    lastCommitAt: string | null;
}
