import { DEFAULT_THRESHOLDS, isDefaultThresholds, toolEnabled } from './review-thresholds';
import { stage1ToFindings } from '../audit/stage1/to-findings';
import { Stage1Result } from '../audit/stage1/types';
import { PipelineService, pipelineRulesKey } from '../audit/pipeline.service';
import { LlmService } from '../llm/llm.service';
import { AuditCacheService } from '../audit/cache.service';
import * as runStage1Module from '../audit/stage1/run-stage1';
import { ReviewRulesService } from '../review-rules/review-rules.service';

jest.mock('../audit/stage1/run-stage1', () => ({ runStage1: jest.fn() }));

describe('toolEnabled', () => {
  it('runs everything by default, and for settings saved before tools could be switched off', () => {
    expect(toolEnabled(DEFAULT_THRESHOLDS, 'ruff')).toBe(true);
    expect(toolEnabled(undefined, 'second-check')).toBe(true);
    expect(toolEnabled({} as never, 'eslint')).toBe(true);
    expect(toolEnabled({ disabledTools: ['ruff'] }, 'ruff')).toBe(false);
  });

  it('counts switched-off tools as a custom setting, so they change the cache key', () => {
    expect(isDefaultThresholds(DEFAULT_THRESHOLDS)).toBe(true);
    const custom = { ...DEFAULT_THRESHOLDS, disabledTools: ['semgrep' as const] };
    expect(isDefaultThresholds(custom)).toBe(false);
    expect(pipelineRulesKey({ thresholds: custom })).not.toBe(pipelineRulesKey({ thresholds: DEFAULT_THRESHOLDS }));
  });
});

describe('complexity findings can be switched off', () => {
  const fn = { name: 'tangled', startLine: 1, endLine: 40, complexity: 40, maxNesting: 6, code: '' };
  const stage1 = {
    lint: [],
    python: [],
    patterns: [],
    tsDiagnostics: [],
    formatted: true,
    formattingSkipped: false,
    semgrep: { skipped: true, reason: 'n/a' },
    functions: [fn],
    riskyFunctions: [],
    clean: true,
  } as unknown as Stage1Result;

  it('reports a very complex function only while complexity is on', () => {
    expect(stage1ToFindings(stage1, DEFAULT_THRESHOLDS).length).toBe(1);
    expect(stage1ToFindings(stage1, { ...DEFAULT_THRESHOLDS, disabledTools: ['complexity'] })).toEqual([]);
  });
});

describe('the second check can be switched off per team', () => {
  it('makes no extra call for a critical finding when the team turned it off', async () => {
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue({
      lint: [],
      python: [],
      tsDiagnostics: [],
      formatted: true,
      formattingSkipped: false,
      semgrep: { skipped: true, reason: 'n/a' },
      functions: [],
      riskyFunctions: [],
      clean: false,
    });
    const critical = {
      severity: 'critical',
      category: 'Security',
      title: 'eval() runs user input',
      line: 1,
      description: 'd',
      rootCause: 'r',
      suggestedFix: 'f',
      examplePatch: null,
      confidence: 0.9,
    };
    const llm = {
      completeStructured: jest.fn().mockResolvedValue({
        result: { verdict: 'do_not_ship', summary: 's', findings: [critical] },
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
      hasEscalationModel: jest.fn().mockReturnValue(false),
    };
    const cache = { hashFor: jest.fn().mockReturnValue('h'), lookup: jest.fn().mockResolvedValue(null), store: jest.fn() };
    const pipeline = new PipelineService(llm as unknown as LlmService, cache as unknown as AuditCacheService);
    const { result } = await pipeline.run({
      filename: 'a.py',
      code: 'x',
      provider: 'openai',
      thresholds: { ...DEFAULT_THRESHOLDS, disabledTools: ['second-check'] },
    });
    expect(llm.completeStructured).toHaveBeenCalledTimes(1);
    expect(result.findings[0].verification).toBeUndefined();
  });
});

describe('ReviewRulesService thresholds', () => {
  const row = {
    minConfidence: 0.4,
    severeMinConfidence: 0.6,
    deepNesting: 4,
    veryHighComplexity: 25,
    optionalSuggestions: true,
    disabledTools: ['ruff', 'retired-tool'],
  };

  it('reads the switched-off tools, ignoring names it no longer knows', async () => {
    const prisma = { reviewSettings: { findUnique: jest.fn().mockResolvedValue(row) } };
    const t = await new ReviewRulesService(prisma as never).thresholds({ id: 'u1', organizationId: null });
    expect(t.disabledTools).toEqual(['ruff']);
  });

  it('saves a new list of switched-off tools', async () => {
    const prisma = {
      reviewSettings: { findUnique: jest.fn().mockResolvedValue(row), upsert: jest.fn().mockResolvedValue(undefined) },
    };
    const out = await new ReviewRulesService(prisma as never).updateThresholds(
      { id: 'u1', organizationId: null },
      { disabledTools: ['semgrep', 'complexity'] },
    );
    expect(out.disabledTools).toEqual(['semgrep', 'complexity']);
    expect(prisma.reviewSettings.upsert.mock.calls[0][0].update.disabledTools).toEqual(['semgrep', 'complexity']);
  });
});
