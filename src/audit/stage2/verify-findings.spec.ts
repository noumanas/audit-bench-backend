import { Finding } from '../../common/types';
import { applyVerification, buildVerifyPrompt } from './verify-findings';
import { PipelineService } from '../pipeline.service';
import { LlmService } from '../../llm/llm.service';
import { AuditCacheService } from '../cache.service';
import * as runStage1Module from '../stage1/run-stage1';

jest.mock('../stage1/run-stage1', () => ({ runStage1: jest.fn() }));

const finding = (over: Partial<Finding>): Finding => ({
  severity: 'high',
  category: 'Security',
  title: 't',
  line: 3,
  description: 'd',
  rootCause: 'r',
  suggestedFix: 'f',
  examplePatch: null,
  confidence: 0.9,
  ...over,
});

describe('buildVerifyPrompt', () => {
  const code = Array.from({ length: 60 }, (_, i) => `line${i + 1}()`).join('\n');

  it('shows each claim next to the code around it, numbered', () => {
    const prompt = buildVerifyPrompt({
      filename: 'a.py',
      code,
      findings: [finding({ title: 'eval() runs user input', line: 30, evidence: '30 | line30()' })],
    });
    expect(prompt).toContain('1. [high] eval() runs user input (line 30)');
    expect(prompt).toContain('Evidence given: 30 | line30()');
    expect(prompt).toContain('10 | line10()');
    expect(prompt).toContain('50 | line50()');
    expect(prompt).not.toContain('| line9()');
    expect(prompt).toContain('model.eval() in PyTorch');
    // A claim about how callers behave must be checked against the callers shown.
    expect(prompt).toContain('Does the claim depend on how callers behave');
    // Rejected only when every call site is shown; otherwise uncertain (kept, without a patch).
    expect(prompt).toContain('If only some callers are shown, or none, it is "uncertain"');
    expect(prompt).not.toContain('changed (">") lines');
  });

  it('marks changed lines and asks about scope in a pull request review', () => {
    const prompt = buildVerifyPrompt({
      filename: 'a.py',
      code,
      findings: [finding({ line: 30 })],
      changedRanges: [{ start: 29, end: 31 }],
    });
    expect(prompt).toContain('> 30 | line30()');
    expect(prompt).toContain('  28 | line28()');
    expect(prompt).toContain('out of scope');
  });
});

describe('applyVerification', () => {
  it('drops rejected findings, downgrades uncertain ones and marks confirmed ones', () => {
    const a = finding({ title: 'a' });
    const b = finding({ title: 'b', severity: 'critical' });
    const c = finding({ title: 'c' });
    const low = finding({ title: 'low', severity: 'low' });
    const { findings, report } = applyVerification(
      [a, low, b, c],
      [a, b, c],
      [
        { index: 1, verdict: 'confirmed', reason: 'line 3 shows it' },
        { index: 2, verdict: 'rejected', reason: 'model.eval() is a PyTorch method' },
        { index: 3, verdict: 'uncertain', reason: 'depends on the caller' },
      ],
    );
    expect(findings.map((f) => [f.title, f.severity, f.verification])).toEqual([
      ['a', 'high', 'confirmed'],
      ['low', 'low', undefined],
      ['c', 'medium', 'uncertain'],
    ]);
    expect(findings[2].confidence).toBe(0.6);
    expect(report).toEqual({
      confirmed: 1,
      uncertain: 1,
      rejected: [{ title: 'b', severity: 'critical', category: 'Security', line: 3, reason: 'model.eval() is a PyTorch method' }],
    });
  });

  it('leaves findings the checker did not answer for, and ignores unknown indexes', () => {
    const a = finding({ title: 'a' });
    const { findings } = applyVerification([a], [a], [{ index: 7, verdict: 'rejected', reason: 'x' }]);
    expect(findings).toEqual([a]);
  });
});

describe('PipelineService: checking severe findings', () => {
  const severe = finding({ severity: 'critical', title: 'eval() runs user input', line: 1 });
  const minor = finding({ severity: 'low', title: 'Long line', line: 1 });

  function setup() {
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
    const llm = { completeStructured: jest.fn(), hasEscalationModel: jest.fn().mockReturnValue(false) };
    const cache = {
      hashFor: jest.fn().mockReturnValue('h'),
      lookup: jest.fn().mockResolvedValue(null),
      store: jest.fn().mockResolvedValue(undefined),
    };
    const pipeline = new PipelineService(llm as unknown as LlmService, cache as unknown as AuditCacheService);
    return { llm, pipeline };
  }
  const review = (findings: Finding[]) => ({
    result: { verdict: 'do_not_ship', summary: 's', findings },
    usage: { inputTokens: 10, outputTokens: 5 },
  });

  afterEach(() => {
    delete process.env.VERIFY_SEVERE_FINDINGS;
  });

  it('drops a severe finding the check rejects and judges the verdict on what is left', async () => {
    const { llm, pipeline } = setup();
    llm.completeStructured.mockResolvedValueOnce(review([severe, minor])).mockResolvedValueOnce({
      result: { results: [{ index: 1, verdict: 'rejected', reason: 'model.eval() is a method' }] },
      usage: { inputTokens: 3, outputTokens: 2 },
    });

    const { result, usage } = await pipeline.run({ filename: 'a.py', code: 'model.eval()', provider: 'openai' });

    expect(llm.completeStructured).toHaveBeenCalledTimes(2);
    expect(llm.completeStructured.mock.calls[1][1]).toContain('1. [critical] eval() runs user input');
    expect(result.findings.map((f) => f.title)).toEqual(['Long line']);
    expect(result.verdict).toBe('pass');
    expect(usage).toEqual({ inputTokens: 13, outputTokens: 7 });
    // Kept, with the reason, so a wrong withdrawal can be spotted; and the AI's findings are marked as such.
    expect(result.withdrawn).toEqual([
      { title: 'eval() runs user input', severity: 'critical', category: 'Security', line: 1, reason: 'model.eval() is a method' },
    ]);
    expect(result.findings[0].source).toBe('ai');
  });

  it('makes no extra call when nothing is critical or high', async () => {
    const { llm, pipeline } = setup();
    llm.completeStructured.mockResolvedValueOnce(review([minor]));
    await pipeline.run({ filename: 'a.py', code: 'x', provider: 'openai' });
    expect(llm.completeStructured).toHaveBeenCalledTimes(1);
  });

  it('can be turned off, and keeps the findings when the check fails', async () => {
    process.env.VERIFY_SEVERE_FINDINGS = 'false';
    const off = setup();
    off.llm.completeStructured.mockResolvedValueOnce(review([severe]));
    await off.pipeline.run({ filename: 'a.py', code: 'x', provider: 'openai' });
    expect(off.llm.completeStructured).toHaveBeenCalledTimes(1);

    delete process.env.VERIFY_SEVERE_FINDINGS;
    const failing = setup();
    failing.llm.completeStructured.mockResolvedValueOnce(review([severe])).mockRejectedValueOnce(new Error('timeout'));
    const { result } = await failing.pipeline.run({ filename: 'a.py', code: 'x', provider: 'openai' });
    expect(result.findings.map((f) => f.title)).toEqual(['eval() runs user input']);
  });

  it("never keeps a verification mark or source the reviewing model wrote itself", async () => {
    const { llm, pipeline } = setup();
    llm.completeStructured.mockResolvedValueOnce(review([{ ...minor, verification: 'confirmed', source: 'tool' }]));
    const { result } = await pipeline.run({ filename: 'a.py', code: 'x', provider: 'openai' });
    expect(result.findings[0].verification).toBeUndefined();
    expect(result.findings[0].source).toBe('ai');
    expect(result.withdrawn).toBeUndefined();
  });
});
