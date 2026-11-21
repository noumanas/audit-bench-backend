import { PipelineService } from './pipeline.service';
import { LlmService } from '../llm/llm.service';
import { AuditCacheService } from './cache.service';
import { Stage1Result } from './stage1/types';
import * as runStage1Module from './stage1/run-stage1';

// An explicit factory (not bare `jest.mock(path)`) — auto-mocking would need
// to load the real module to derive its shape, and that module's transitive
// chain hits prettier's ESM-only dynamic import, which Jest's default CJS
// environment can't execute. Supplying the shape ourselves avoids ever
// loading the real thing.
jest.mock('./stage1/run-stage1', () => ({ runStage1: jest.fn() }));

function makeStage1(overrides: Partial<Stage1Result> = {}): Stage1Result {
  return {
    lint: [],
    python: [],
    tsDiagnostics: [],
    formatted: true,
    formattingSkipped: false,
    semgrep: { skipped: true, reason: 'not configured' },
    functions: [],
    riskyFunctions: [],
    clean: true,
    ...overrides,
  };
}

/**
 * This is the highest-blast-radius decision in the whole cost model: get it
 * wrong one way and every audit silently costs money it shouldn't; get it
 * wrong the other way and Stage 1-only findings quietly replace real AI
 * review. Neither failure mode is visible from the API response shape, so
 * it's exactly the kind of bug this product's own review is built to catch
 * in *other* people's code — worth covering in its own.
 */
describe('PipelineService — Stage 1 → AI escalation', () => {
  let llm: { completeStructured: jest.Mock; hasEscalationModel: jest.Mock };
  let cache: { hashFor: jest.Mock; lookup: jest.Mock; store: jest.Mock };
  let pipeline: PipelineService;

  beforeEach(() => {
    jest.clearAllMocks();
    llm = {
      completeStructured: jest.fn(),
      hasEscalationModel: jest.fn().mockReturnValue(false),
    };
    cache = {
      hashFor: jest.fn().mockReturnValue('hash123'),
      lookup: jest.fn().mockResolvedValue(null),
      store: jest.fn().mockResolvedValue(undefined),
    };
    pipeline = new PipelineService(llm as unknown as LlmService, cache as unknown as AuditCacheService);
  });

  it('skips the AI call (and the quota gate) entirely when Stage 1 comes back clean', async () => {
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(makeStage1({ clean: true }));
    const beforeAiCall = jest.fn();

    const { result, fromCache, usage } = await pipeline.run(
      { filename: 'a.ts', code: 'const x = 1;', provider: 'openai' },
      { beforeAiCall },
    );

    expect(llm.completeStructured).not.toHaveBeenCalled();
    expect(beforeAiCall).not.toHaveBeenCalled();
    expect(result.aiInvoked).toBe(false);
    expect(fromCache).toBe(false);
    expect(cache.store).toHaveBeenCalledTimes(1);
    expect(usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it('reviews a pull request hunk with the AI even when Stage 1 is clean (e.g. a Java file)', async () => {
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(makeStage1({ clean: true }));
    llm.completeStructured.mockResolvedValue({
      result: { verdict: 'pass', summary: 'ok', findings: [] },
      usage: { inputTokens: 80, outputTokens: 20 },
    });
    const code = Array.from({ length: 30 }, (_, i) => `line${i + 1}();`).join('\n');

    const { result } = await pipeline.run({
      filename: 'Service.java',
      code,
      provider: 'openai',
      changedLineRanges: [{ start: 10, end: 12 }],
    });

    expect(result.aiInvoked).toBe(true);
    const prompt: string = llm.completeStructured.mock.calls[0][1];
    expect(prompt).toContain('reviewing a pull request');
    expect(prompt).toContain('> 10 | line10();');
    expect(prompt).toContain('   2 | line2();'.trimStart());
    expect(prompt).not.toContain('line1();\n');
  });

  it("drops findings the team's learned rules suppress, and judges the verdict on what's left", async () => {
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(makeStage1({ clean: false }));
    llm.completeStructured.mockResolvedValue({
      result: {
        verdict: 'do_not_ship',
        summary: 's',
        findings: [
          {
            severity: 'critical',
            category: 'Logic',
            title: 'The `x` value is never checked',
            line: 1,
            description: 'd',
            rootCause: 'r',
            suggestedFix: 'f',
            examplePatch: null,
            confidence: 0.9,
          },
          {
            severity: 'low',
            category: 'Maintainability',
            title: 'Long function',
            line: 2,
            description: 'd',
            rootCause: 'r',
            suggestedFix: 'f',
            examplePatch: null,
            confidence: 0.9,
          },
        ],
      },
      usage: { inputTokens: 1, outputTokens: 1 },
    });

    const { result } = await pipeline.run({
      filename: 'a.ts',
      code: 'x',
      provider: 'openai',
      teamRules: 'Team rules (follow them; they override the defaults above):\n- We use tabs.',
      suppressFingerprints: ['logic:checked-never-value'],
      rulesKey: 'abc',
    });

    expect(result.findings.map((f) => f.title)).toEqual(['Long function']);
    expect(result.verdict).toBe('pass');
    expect(cache.hashFor).toHaveBeenCalledWith('x', 'openai', undefined, undefined, 'abc');
    expect(llm.completeStructured.mock.calls[0][1]).toContain('- We use tabs.');
  });

  it('never stores source code: function bodies are stripped before the result is cached', async () => {
    const fn = { name: 'charge', startLine: 1, endLine: 3, code: 'secret source', complexity: 2, callsInFile: [] };
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(
      makeStage1({ clean: false, functions: [fn], riskyFunctions: [{ fn, score: 9, reasons: ['r'] }] }),
    );
    llm.completeStructured.mockResolvedValue({
      result: { verdict: 'pass', summary: 's', findings: [] },
      usage: { inputTokens: 1, outputTokens: 1 },
    });

    const { result } = await pipeline.run({ filename: 'a.ts', code: 'x', provider: 'openai' });

    expect(llm.completeStructured.mock.calls[0][1]).toContain('secret source'); // the AI still sees it
    const stored = cache.store.mock.calls[0][1];
    expect(JSON.stringify(stored)).not.toContain('secret source');
    expect(JSON.stringify(result)).not.toContain('secret source');
  });

  it('keeps a free public PR review local-only', async () => {
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(makeStage1({ clean: true }));
    const { result } = await pipeline.run({
      filename: 'Service.java',
      code: 'x',
      provider: 'openai',
      changedLineRanges: [{ start: 1, end: 1 }],
      localOnly: true,
    });
    expect(result.aiInvoked).toBe(false);
    expect(llm.completeStructured).not.toHaveBeenCalled();
  });

  // From a real review: a PR that added 3 lines to server/task_llm.go was told
  // to refactor two big functions hundreds of lines away that it never touched.
  it('in a PR review, only reports complexity for functions the change touched', async () => {
    const fn = (name: string, startLine: number, endLine: number) => ({
      name,
      startLine,
      endLine,
      code: '',
      complexity: 80,
      maxNesting: 0,
      callsInFile: [],
    });
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(
      makeStage1({ functions: [fn('completeTaskLLM', 355, 431), fn('agentsForTask', 790, 850)] }),
    );
    const { result } = await pipeline.run({
      filename: 'server/task_llm.go',
      code: 'x',
      provider: 'openai',
      changedLineRanges: [{ start: 807, end: 813 }],
      localOnly: true,
    });
    expect(result.findings.map((f) => f.title)).toEqual(['Very large number of branches in agentsForTask()']);
  });

  it('escalates to a real AI call when Stage 1 flags something risky', async () => {
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(makeStage1({ clean: false }));
    llm.completeStructured.mockResolvedValue({
      result: { verdict: 'needs_work', summary: 'found stuff', findings: [] },
      usage: { inputTokens: 100, outputTokens: 50 },
    });
    const beforeAiCall = jest.fn().mockResolvedValue(undefined);

    const { result, usage } = await pipeline.run(
      { filename: 'a.ts', code: 'const x = 1;', provider: 'openai' },
      { beforeAiCall },
    );

    expect(beforeAiCall).toHaveBeenCalledTimes(1);
    expect(llm.completeStructured).toHaveBeenCalledTimes(1);
    expect(result.aiInvoked).toBe(true);
    expect(usage).toEqual({ inputTokens: 100, outputTokens: 50 });
  });

  it('never touches the AI or the quota gate on a cache hit, even when Stage 1 would otherwise flag it', async () => {
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(makeStage1({ clean: false }));
    cache.lookup.mockResolvedValue({
      verdict: 'pass',
      summary: 'cached',
      findings: [],
      stage1: null,
      aiInvoked: false,
    });
    const beforeAiCall = jest.fn();

    const { fromCache, usage } = await pipeline.run(
      { filename: 'a.ts', code: 'const x = 1;', provider: 'openai' },
      { beforeAiCall },
    );

    expect(fromCache).toBe(true);
    expect(llm.completeStructured).not.toHaveBeenCalled();
    expect(beforeAiCall).not.toHaveBeenCalled();
    expect(usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it('propagates a quota rejection from beforeAiCall instead of spending on the LLM call', async () => {
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(makeStage1({ clean: false }));
    const beforeAiCall = jest.fn().mockRejectedValue(new Error('quota exceeded'));

    await expect(
      pipeline.run({ filename: 'a.ts', code: 'const x = 1;', provider: 'openai' }, { beforeAiCall }),
    ).rejects.toThrow('quota exceeded');

    expect(llm.completeStructured).not.toHaveBeenCalled();
  });

  it('localOnly never calls the AI or caches a partial result, even when Stage 1 flags risky code', async () => {
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(makeStage1({ clean: false }));
    const beforeAiCall = jest.fn();

    const { result, usage, fromCache } = await pipeline.run(
      { filename: 'a.ts', code: 'eval(x)', provider: 'openai', localOnly: true },
      { beforeAiCall },
    );

    expect(llm.completeStructured).not.toHaveBeenCalled();
    expect(beforeAiCall).not.toHaveBeenCalled();
    expect(cache.store).not.toHaveBeenCalled();
    expect(result.aiInvoked).toBe(false);
    expect(fromCache).toBe(false);
    expect(usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });
});

describe('PipelineService — cache keys', () => {
  const setup = (cached: unknown) => {
    const llm = {
      completeStructured: jest.fn().mockResolvedValue({
        result: { verdict: 'pass', summary: 'Reviewed.', findings: [] },
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
      hasEscalationModel: jest.fn().mockReturnValue(false),
    };
    const cache = {
      hashFor: jest.fn().mockReturnValue('hash123'),
      lookup: jest.fn().mockResolvedValue(cached),
      store: jest.fn().mockResolvedValue(undefined),
    };
    (runStage1Module.runStage1 as jest.Mock).mockResolvedValue(makeStage1({ clean: true }));
    return {
      llm,
      cache,
      pipeline: new PipelineService(llm as unknown as LlmService, cache as unknown as AuditCacheService),
    };
  };
  const changed = [{ start: 1, end: 1 }];

  it('never serves a cached local-only result to a full PR review: the AI still runs', async () => {
    const localOnly = {
      verdict: 'pass',
      summary: 'Local checks found nothing.',
      findings: [],
      stage1: null,
      aiInvoked: false,
    };
    const { llm, pipeline } = setup(localOnly);
    const { result, fromCache } = await pipeline.run({
      filename: 'a.ts',
      code: 'x',
      provider: 'openai',
      changedLineRanges: changed,
    });
    expect(fromCache).toBe(false);
    expect(result.aiInvoked).toBe(true);
    expect(llm.completeStructured).toHaveBeenCalled();
  });

  it('keys local-only PR reviews apart from full ones', async () => {
    const { cache, pipeline } = setup(null);
    await pipeline.run({
      filename: 'a.ts',
      code: 'x',
      provider: 'openai',
      changedLineRanges: changed,
      localOnly: true,
    });
    expect(cache.hashFor.mock.calls[0][4]).toBe('mode:local');
  });

  it("puts team rules and suppressions in the key even when the caller didn't pass rulesKey", async () => {
    const { cache, pipeline } = setup(null);
    await pipeline.run({ filename: 'a.ts', code: 'x', provider: 'openai', suppressFingerprints: ['logic:x'] });
    await pipeline.run({ filename: 'a.ts', code: 'x', provider: 'openai' });
    expect(cache.hashFor.mock.calls[0][4]).toMatch(/^[0-9a-f]{16}$/);
    expect(cache.hashFor.mock.calls[1][4]).toBeUndefined();
  });
});
