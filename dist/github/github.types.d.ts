import { ScannedFile } from '../analysis/types';
import { PrSnapshot } from '../common/merge-readiness';
import { LineRange } from '../common/diff-ranges';
export interface GithubRepoSummary {
    id: number;
    owner: string;
    name: string;
    fullName: string;
    private: boolean;
    description: string | null;
    defaultBranch: string;
    updatedAt: string;
    htmlUrl: string;
}
export interface GithubPrSummary {
    number: number;
    title: string;
    headRef: string;
    baseRef: string;
    draft: boolean;
    updatedAt: string;
    htmlUrl: string;
}
export interface GithubPrFile {
    path: string;
    content: string;
    changedRanges: LineRange[];
    addedLines?: number[];
    status: 'added' | 'modified' | 'renamed';
}
export interface GithubPrDetails {
    files: GithubPrFile[];
    headSha: string;
    url: string;
    headRef: string;
    baseRef: string;
    snapshot?: PrSnapshot;
    repoFiles?: ScannedFile[];
}
