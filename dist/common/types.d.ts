export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export type Verdict = 'pass' | 'needs_work' | 'do_not_ship';
export type FindingCategory = 'Security' | 'Logic' | 'Performance' | 'Architecture' | 'Maintainability' | 'Testing' | 'Semantic Accuracy' | 'Reliability' | 'Data Integrity' | 'API Design' | 'Concurrency' | 'Resource Management';
export interface Finding {
    severity: Severity;
    category: FindingCategory;
    title: string;
    line: number | null;
    endLine?: number | null;
    description: string;
    rootCause: string;
    suggestedFix: string;
    examplePatch: string | null;
    replacement?: string | null;
    confidence: number;
    evidence?: string | null;
    failureScenario?: string | null;
    testEvidence?: string | null;
    verification?: 'confirmed' | 'uncertain';
    source?: 'ai' | 'tool';
}
export interface AuditResult {
    verdict: Verdict;
    summary: string;
    findings: Finding[];
}
export type LlmProviderName = 'anthropic' | 'openai' | 'gemini' | 'deepseek' | 'glm' | 'qwen' | 'kimi' | 'xai' | 'mistral' | 'minimax';
export interface TokenUsage {
    inputTokens: number;
    outputTokens: number;
}
export declare const ZERO_USAGE: TokenUsage;
export declare function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage;
