import { ScannedFile } from './types';
export interface DependencyVulnerability {
    package: string;
    severity: string;
    title: string;
    url: string;
    range: string;
}
export declare function auditDependencies(files: ScannedFile[]): Promise<DependencyVulnerability[]>;
export interface PinnedPackage {
    name: string;
    version: string;
    ecosystem: string;
}
export declare function touchesDependencyFiles(files: ScannedFile[]): boolean;
export declare function packagesAddedByChange(files: ScannedFile[]): PinnedPackage[];
export declare function auditChangedDependencies(files: ScannedFile[]): Promise<DependencyVulnerability[] | null>;
