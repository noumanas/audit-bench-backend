import * as ts from 'typescript';
import { pythonSyntaxErrors } from '../audit/stage1/ruff-check';

export type FixCheckStatus = 'passed' | 'failed' | 'warning' | 'skipped';

export interface FixCheck {
  name: 'changed' | 'complete' | 'syntax' | 'exports' | 'size';
  status: FixCheckStatus;
  detail: string;
}

export interface FixValidation {
  /**
   * passed: every check that applies to this language ran and passed.
   * failed: at least one check failed; the fix should not be committed as is.
   * not_checked: no syntax check exists for this language, so the fix is an
   * unverified suggestion (still checked for truncation and no-op changes).
   */
  status: 'passed' | 'failed' | 'not_checked';
  checks: FixCheck[];
  /** One sentence for the person deciding whether to commit. */
  summary: string;
}

const SCRIPT_FILE = /\.(m|c)?(t|j)sx?$/i;
const JSON_FILE = /\.json$/i;
const PYTHON_FILE = /\.pyi?$/i;

export interface FixValidationOptions {
  /** Python syntax errors before and after the fix, from Ruff (see validateFixWithTools). Absent when Ruff isn't available. */
  pythonSyntax?: { before: string[]; after: string[] };
}

/** Top-level functions, classes and assignments in a Python module: what other modules can import from it. */
export function pythonTopLevelNames(code: string): Set<string> {
  const names = new Set<string>();
  for (const line of code.split('\n')) {
    const m = /^(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)|^([A-Za-z_]\w*)\s*(?::[^=]+)?=(?!=)/.exec(line);
    const name = m?.[1] ?? m?.[2];
    if (name && !name.startsWith('_')) names.add(name);
  }
  return names;
}

/** Syntax errors only: a type check needs the project's dependencies and config, which a single file doesn't have. */
function scriptSyntaxErrors(code: string, path: string): string[] {
  const options: ts.CompilerOptions = { target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext, noEmit: true };
  if (/x$/i.test(path)) options.jsx = ts.JsxEmit.Preserve;
  const out = ts.transpileModule(code, { compilerOptions: options, fileName: path, reportDiagnostics: true });
  return (out.diagnostics ?? [])
    .filter((d) => d.category === ts.DiagnosticCategory.Error)
    .map((d) => {
      const line = d.file && d.start != null ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : null;
      const text = ts.flattenDiagnosticMessageText(d.messageText, ' ');
      return line ? `line ${line}: ${text}` : text;
    });
}

function jsonSyntaxError(code: string): string | null {
  try {
    JSON.parse(code);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : 'Invalid JSON';
  }
}

/** Names a script file exports, so a fix that drops one (and breaks every importer) is caught. */
export function exportedNames(code: string, path: string): Set<string> {
  const names = new Set<string>();
  const source = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, false);
  const isExported = (node: ts.Node) =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const isDefault = (node: ts.Node) =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

  for (const stmt of source.statements) {
    if (ts.isExportAssignment(stmt)) {
      names.add('default');
    } else if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        stmt.exportClause.elements.forEach((e) => names.add(e.name.text));
      } else if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        names.add(`* from ${stmt.moduleSpecifier.text}`);
      }
    } else if (isExported(stmt)) {
      if (isDefault(stmt)) {
        names.add('default');
      } else if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name)) names.add(decl.name.text);
        }
      } else if (
        (ts.isFunctionDeclaration(stmt) ||
          ts.isClassDeclaration(stmt) ||
          ts.isInterfaceDeclaration(stmt) ||
          ts.isTypeAliasDeclaration(stmt) ||
          ts.isEnumDeclaration(stmt)) &&
        stmt.name
      ) {
        names.add(stmt.name.text);
      }
    }
  }
  return names;
}

/** Lines in `a` that `b` doesn't have, counting repeats: a rough size of the change without needing positions. */
function linesRemoved(a: string[], b: string[]): number {
  const counts = new Map<string, number>();
  for (const line of b) counts.set(line, (counts.get(line) ?? 0) + 1);
  let removed = 0;
  for (const line of a) {
    const n = counts.get(line) ?? 0;
    if (n > 0) counts.set(line, n - 1);
    else removed++;
  }
  return removed;
}

const nonBlank = (lines: string[]) => lines.filter((l) => l.trim() !== '');

/**
 * Checks an AI-written fix before anyone is shown it as a fix: that it
 * changed something, came back whole, still parses, still exports what the
 * original exported, and didn't rewrite most of the file. Nothing is run:
 * the code is only parsed. Passing means "safe to review", not "tested".
 */
export function validateFix(original: string, fixed: string, path: string, opts: FixValidationOptions = {}): FixValidation {
  const checks: FixCheck[] = [];
  const before = original.split('\n');
  const after = fixed.split('\n');

  if (original.trim() === fixed.trim()) {
    checks.push({ name: 'changed', status: 'failed', detail: 'The fix returned the file unchanged.' });
    return finish(checks, false);
  }

  // Whole-file output is where a model most often cuts off or replaces code with "...".
  const beforeLines = nonBlank(before).length;
  const afterLines = nonBlank(after).length;
  const elided = /^\s*(\/\/|#)\s*\.\.\.|\/\/\s*(rest|remainder) of (the )?(file|code)|\.\.\.\s*(existing|unchanged|rest of)/i;
  if (beforeLines >= 20 && afterLines < beforeLines * 0.7) {
    checks.push({
      name: 'complete',
      status: 'failed',
      detail: `The fixed file has ${afterLines} lines of code against ${beforeLines} before, so part of it is probably missing.`,
    });
  } else if (after.some((l) => elided.test(l)) && !before.some((l) => elided.test(l))) {
    checks.push({ name: 'complete', status: 'failed', detail: 'The fix replaced part of the file with a placeholder comment.' });
  } else {
    checks.push({ name: 'complete', status: 'passed', detail: 'The whole file came back.' });
  }

  let syntaxChecked = false;
  if (SCRIPT_FILE.test(path)) {
    syntaxChecked = true;
    // Only errors the fix introduced: a file that already had one shouldn't fail the fix for it.
    const existing = new Set(scriptSyntaxErrors(original, path).map((e) => e.replace(/^line \d+: /, '')));
    const introduced = scriptSyntaxErrors(fixed, path).filter((e) => !existing.has(e.replace(/^line \d+: /, '')));
    checks.push(
      introduced.length
        ? { name: 'syntax', status: 'failed', detail: `Syntax error after the fix, ${introduced.slice(0, 2).join('; ')}.` }
        : { name: 'syntax', status: 'passed', detail: 'The fixed file parses without syntax errors.' },
    );

    const lost = [...exportedNames(original, path)].filter((name) => !exportedNames(fixed, path).has(name));
    checks.push(
      lost.length
        ? {
            name: 'exports',
            status: 'failed',
            detail: `The fix removes ${lost.length === 1 ? 'an export' : 'exports'} other files may import: ${lost.slice(0, 5).join(', ')}.`,
          }
        : { name: 'exports', status: 'passed', detail: 'Everything the file exported is still exported.' },
    );
  } else if (JSON_FILE.test(path)) {
    syntaxChecked = true;
    const wasValid = jsonSyntaxError(original) === null;
    const error = jsonSyntaxError(fixed);
    checks.push(
      error && wasValid
        ? { name: 'syntax', status: 'failed', detail: `The fixed file is not valid JSON: ${error}.` }
        : { name: 'syntax', status: 'passed', detail: 'The fixed file is valid JSON.' },
    );
  } else if (PYTHON_FILE.test(path) && opts.pythonSyntax) {
    syntaxChecked = true;
    const existing = new Set(opts.pythonSyntax.before.map((e) => e.replace(/^line \S+: /, '')));
    const introduced = opts.pythonSyntax.after.filter((e) => !existing.has(e.replace(/^line \S+: /, '')));
    checks.push(
      introduced.length
        ? { name: 'syntax', status: 'failed', detail: `Syntax error after the fix, ${introduced.slice(0, 2).join('; ')}.` }
        : { name: 'syntax', status: 'passed', detail: 'The fixed file parses without syntax errors.' },
    );
    const after = pythonTopLevelNames(fixed);
    const lost = [...pythonTopLevelNames(original)].filter((name) => !after.has(name));
    checks.push(
      lost.length
        ? {
            name: 'exports',
            status: 'failed',
            detail: `The fix removes top-level ${lost.length === 1 ? 'name' : 'names'} other modules may import: ${lost.slice(0, 5).join(', ')}.`,
          }
        : { name: 'exports', status: 'passed', detail: 'Every public top-level name is still defined.' },
    );
  } else {
    checks.push({ name: 'syntax', status: 'skipped', detail: 'No syntax check for this file type yet.' });
  }

  const removed = linesRemoved(nonBlank(before), nonBlank(after));
  if (beforeLines >= 20 && removed > beforeLines * 0.5) {
    checks.push({
      name: 'size',
      status: 'warning',
      detail: `The fix rewrote ${removed} of ${beforeLines} lines, far more than a targeted fix needs. Check it didn't change unrelated code.`,
    });
  }

  return finish(checks, syntaxChecked);
}

function finish(checks: FixCheck[], syntaxChecked: boolean): FixValidation {
  const failed = checks.filter((c) => c.status === 'failed');
  if (failed.length) {
    return { status: 'failed', checks, summary: `This fix failed an automatic check: ${failed[0].detail} Don't commit it as is.` };
  }
  if (!syntaxChecked) {
    return {
      status: 'not_checked',
      checks,
      summary: 'AI-generated suggestion, not checked automatically for this file type. Review it carefully before committing.',
    };
  }
  return {
    status: 'passed',
    checks,
    summary: 'Checked automatically: the fixed file parses and keeps its exports. It has not been compiled against your project or run against your tests.',
  };
}

/**
 * validateFix plus the checks that need an external tool: for Python, Ruff's
 * parser. Without Ruff, a Python fix is labelled "not checked", as before.
 */
export async function validateFixWithTools(original: string, fixed: string, path: string): Promise<FixValidation> {
  if (!PYTHON_FILE.test(path) || original.trim() === fixed.trim()) return validateFix(original, fixed, path);
  const [before, after] = await Promise.all([pythonSyntaxErrors(original, path), pythonSyntaxErrors(fixed, path)]);
  return validateFix(original, fixed, path, before && after ? { pythonSyntax: { before, after } } : {});
}
