import { commentLines, inlineCommentBody, parseFindingComment } from './inline-comment';

const finding = {
  path: 'tests/mcp-live-smoke.test.mjs',
  line: 233,
  endLine: 235,
  severity: 'medium',
  title: 'Auth-link failures lack tests',
  description: 'The new smoke check has no tests for the failures it is meant to catch.',
  category: 'Testing',
  rootCause: 'The fixture only returns the happy path.',
  suggestedFix: 'Add cases where /auth.md redirects and assert the run fails.',
  examplePatch: "if (req.url === '/auth.md') {\n  res.writeHead(302, { Location: '/elsewhere' }).end();\n}",
  confidence: 0.82,
};

describe('commentLines', () => {
  it('covers the finding range when it sits inside one hunk', () => {
    expect(commentLines(finding, [{ start: 220, end: 260 }])).toEqual({ start: 233, end: 235 });
  });

  it('clips the range to the hunk holding the first line', () => {
    expect(commentLines(finding, [{ start: 230, end: 234 }])).toEqual({ start: 233, end: 234 });
  });

  it('skips findings outside the diff, or without a line', () => {
    expect(commentLines(finding, [{ start: 1, end: 10 }])).toBeNull();
    expect(commentLines({ ...finding, line: null }, [{ start: 1, end: 300 }])).toBeNull();
  });

  it('falls back to a single line for no end line, or one far too long', () => {
    expect(commentLines({ ...finding, endLine: null })).toEqual({ start: 233, end: 233 });
    expect(commentLines({ ...finding, endLine: 900 })).toEqual({ start: 233, end: 233 });
  });
});

describe('inlineCommentBody', () => {
  it('reads like a reviewer: priority, category and headline, what, why, fix, example, agent prompt and reply hint', () => {
    const body = inlineCommentBody(finding);
    const lines = body.split('\n');
    expect(lines[0]).toBe('<!-- audit-bench:finding -->');
    expect(lines[1]).toMatch(/^<!-- audit-bench:meta \{.*\} -->$/);
    expect(lines[2]).toBe('🟡 **P2** 🧪 **Auth-link failures lack tests**');
    expect(body).toContain('**Why it happens:** The fixture only returns the happy path.');
    expect(body).toContain('**Suggested fix:** Add cases where /auth.md redirects');
    expect(body).toContain("```mjs\nif (req.url === '/auth.md') {");
    expect(body).toContain('<summary>🤖 Prompt for AI agents</summary>');
    expect(body).toContain('In tests/mcp-live-smoke.test.mjs around lines 233-235: Auth-link failures lack tests.');
    expect(body.trim().split('\n').pop()).toBe(
      '<sub>82% confidence · 💬 Reply here and Audit Bench Ai will recheck the code · 👀 to acknowledge · 👍/👎 teaches it what your team wants</sub>',
    );
  });

  it('maps severity to priority: critical P0 down to low P3', () => {
    expect(inlineCommentBody({ ...finding, severity: 'critical' })).toContain('🔴 **P0**');
    expect(inlineCommentBody({ ...finding, severity: 'high' })).toContain('🟠 **P1**');
    expect(inlineCommentBody({ ...finding, severity: 'low' })).toContain('🔵 **P3**');
  });

  it('says how it was verified: the evidence and a confirmed second check', () => {
    const body = inlineCommentBody({ ...finding, evidence: 'line 233 only stubs the 200 response', verification: 'confirmed' });
    expect(body).toContain(
      '**How this was verified:** line 233 only stubs the 200 response A second, independent check confirmed it against the code.',
    );
    expect(body.indexOf('**How this was verified:**')).toBeLessThan(body.indexOf('**Why it happens:**'));
  });

  it('says when a code check, not AI, found it, without a confidence score', () => {
    const body = inlineCommentBody({ ...finding, source: 'tool' });
    expect(body).toContain('Found by a deterministic code check, not AI.');
    expect(body.trim().split('\n').pop()).not.toContain('confidence');
  });

  it('keeps a hidden title from closing its HTML comment, and still parses it', () => {
    const tricky = { ...finding, title: 'Arrow --> breaks <!-- comments' };
    const body = inlineCommentBody(tricky);
    expect(body.split('\n')[1]).not.toMatch(/-->.*-->/);
    expect(parseFindingComment(body)).toEqual({ category: 'Testing', title: 'Arrow --> breaks <!-- comments' });
  });

  it('writes a visible, parseable header for plain-Markdown hosts', () => {
    const body = inlineCommentBody(finding, { plain: true });
    expect(body.split('\n')[0]).toBe('**🤖 Audit Bench Ai (automated) | P2 | 🧪 Testing | 🟡 Medium**');
    expect(body).not.toContain('<!--');
    expect(parseFindingComment(body)).toEqual({ category: 'Testing', title: 'Auth-link failures lack tests' });
  });

  it('still reads comments posted in the previous format', () => {
    const old = '<!-- audit-bench:finding -->\n**🧪 Testing | 🟡 Medium**\n\n**Auth-link failures lack tests**\n\nThe smoke check has no tests.';
    expect(parseFindingComment(old)).toEqual({ category: 'Testing', title: 'Auth-link failures lack tests' });
  });

  // Reported false positive: an unconfirmed finding came with a one-click change that would have double-counted.
  it('offers no one-click change or patch for a finding the second check could not confirm', () => {
    const body = inlineCommentBody(
      { ...finding, verification: 'uncertain', replacement: 'const counts = applyDelta(base);' },
      { at: { start: 233, end: 235 } },
    );
    expect(body).not.toContain('```suggestion');
    expect(body).not.toContain("```mjs\nif (req.url === '/auth.md')");
    expect(body).toContain('_No code change is suggested until this is confirmed._');
    expect(body).toContain('This was NOT confirmed: first check the callers');
    // A confirmed one still gets its suggestion.
    const sure = inlineCommentBody({ ...finding, verification: 'confirmed', replacement: 'x();' }, { at: { start: 233, end: 235 } });
    expect(sure).toContain('```suggestion');
  });

  it('marks a finding the second check could not confirm', () => {
    const body = inlineCommentBody({ ...finding, verification: 'uncertain' });
    expect(body).toContain("> ⚠️ **Needs review:** a second check couldn't confirm this");
    expect(body).not.toContain('Confirmed by a second check');
    // The headline still parses, so reactions and replies keep working.
    expect(parseFindingComment(body)).toEqual({ category: 'Testing', title: 'Auth-link failures lack tests' });
  });

  it('fences a patch that itself contains backticks', () => {
    const body = inlineCommentBody({ ...finding, examplePatch: 'const s = ```x```;' });
    expect(body).toContain('````mjs\nconst s = ```x```;\n````');
  });
});

describe('parseFindingComment', () => {
  it('reads the category and title back out of our own comment', () => {
    expect(parseFindingComment(inlineCommentBody(finding))).toEqual({
      category: 'Testing',
      title: 'Auth-link failures lack tests',
    });
  });

  it('ignores comments that are not ours', () => {
    expect(parseFindingComment('**Looks good** to me')).toBeNull();
  });
});

describe('one-click suggestions', () => {
  const fix = { ...finding, line: 233, endLine: 235, replacement: 'const a = 1;\nconst b = 2;\nconst c = 3;' };

  it('adds a GitHub suggestion when the comment covers exactly the lines it replaces', () => {
    const body = inlineCommentBody(fix, { at: { start: 233, end: 235 } });
    expect(body).toContain('```suggestion\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```');
    expect(body).not.toContain('```mjs'); // the example patch isn't repeated
  });

  it('falls back to the example when the comment was clipped to fewer lines', () => {
    const body = inlineCommentBody(fix, { at: { start: 233, end: 234 } });
    expect(body).not.toContain('```suggestion');
    expect(body).toContain('```mjs');
  });

  it('never adds a suggestion to plain-Markdown hosts or without a replacement', () => {
    expect(inlineCommentBody(fix, { plain: true, at: { start: 233, end: 235 } })).not.toContain('```suggestion');
    expect(inlineCommentBody(finding, { at: { start: 233, end: 235 } })).not.toContain('```suggestion');
  });
});
