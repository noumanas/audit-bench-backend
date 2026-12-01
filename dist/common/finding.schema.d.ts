import { z } from 'zod';
export declare const FINDING_CATEGORIES: readonly ["Security", "Logic", "Performance", "Architecture", "Maintainability", "Testing", "Semantic Accuracy", "Reliability", "Data Integrity", "API Design", "Concurrency", "Resource Management"];
export declare const findingSchema: z.ZodObject<{
    severity: z.ZodEnum<{
        info: "info";
        critical: "critical";
        high: "high";
        medium: "medium";
        low: "low";
    }>;
    category: z.ZodEnum<{
        Security: "Security";
        Logic: "Logic";
        Performance: "Performance";
        Architecture: "Architecture";
        Maintainability: "Maintainability";
        Testing: "Testing";
        "Semantic Accuracy": "Semantic Accuracy";
        Reliability: "Reliability";
        "Data Integrity": "Data Integrity";
        "API Design": "API Design";
        Concurrency: "Concurrency";
        "Resource Management": "Resource Management";
    }>;
    title: z.ZodString;
    line: z.ZodDefault<z.ZodOptional<z.ZodNullable<z.ZodNumber>>>;
    endLine: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
    description: z.ZodString;
    rootCause: z.ZodString;
    suggestedFix: z.ZodString;
    examplePatch: z.ZodDefault<z.ZodOptional<z.ZodNullable<z.ZodString>>>;
    replacement: z.ZodOptional<z.ZodNullable<z.ZodString>>;
    confidence: z.ZodNumber;
    evidence: z.ZodOptional<z.ZodNullable<z.ZodString>>;
    failureScenario: z.ZodOptional<z.ZodNullable<z.ZodString>>;
    testEvidence: z.ZodOptional<z.ZodNullable<z.ZodString>>;
    verification: z.ZodOptional<z.ZodEnum<{
        confirmed: "confirmed";
        uncertain: "uncertain";
    }>>;
    source: z.ZodOptional<z.ZodEnum<{
        ai: "ai";
        tool: "tool";
    }>>;
}, z.core.$strip>;
export interface WithdrawnFinding {
    title: string;
    severity: string;
    category: string;
    line: number | null;
    reason: string;
}
export declare const auditResultSchema: z.ZodObject<{
    verdict: z.ZodEnum<{
        pass: "pass";
        needs_work: "needs_work";
        do_not_ship: "do_not_ship";
    }>;
    summary: z.ZodString;
    findings: z.ZodArray<z.ZodObject<{
        severity: z.ZodEnum<{
            info: "info";
            critical: "critical";
            high: "high";
            medium: "medium";
            low: "low";
        }>;
        category: z.ZodEnum<{
            Security: "Security";
            Logic: "Logic";
            Performance: "Performance";
            Architecture: "Architecture";
            Maintainability: "Maintainability";
            Testing: "Testing";
            "Semantic Accuracy": "Semantic Accuracy";
            Reliability: "Reliability";
            "Data Integrity": "Data Integrity";
            "API Design": "API Design";
            Concurrency: "Concurrency";
            "Resource Management": "Resource Management";
        }>;
        title: z.ZodString;
        line: z.ZodDefault<z.ZodOptional<z.ZodNullable<z.ZodNumber>>>;
        endLine: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
        description: z.ZodString;
        rootCause: z.ZodString;
        suggestedFix: z.ZodString;
        examplePatch: z.ZodDefault<z.ZodOptional<z.ZodNullable<z.ZodString>>>;
        replacement: z.ZodOptional<z.ZodNullable<z.ZodString>>;
        confidence: z.ZodNumber;
        evidence: z.ZodOptional<z.ZodNullable<z.ZodString>>;
        failureScenario: z.ZodOptional<z.ZodNullable<z.ZodString>>;
        testEvidence: z.ZodOptional<z.ZodNullable<z.ZodString>>;
        verification: z.ZodOptional<z.ZodEnum<{
            confirmed: "confirmed";
            uncertain: "uncertain";
        }>>;
        source: z.ZodOptional<z.ZodEnum<{
            ai: "ai";
            tool: "tool";
        }>>;
    }, z.core.$strip>>;
}, z.core.$strip>;
export type Finding = z.infer<typeof findingSchema>;
export declare const FINDING_STATUSES: readonly ["open", "in_progress", "wont_fix"];
export type FindingStatus = (typeof FINDING_STATUSES)[number];
export type FindingStatuses = Record<number, FindingStatus>;
