import { execFile } from 'child_process';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import * as path from 'path';
import { PythonFinding } from './types';

/**
 * Ruff (https://docs.astral.sh/ruff/) reads Python into a syntax tree, so it
 * knows `model.eval()` is a method call and `eval(x)` is the built-in: the
 * difference a keyword match can't see. One static binary, no Python
 * runtime needed. Optional: without it on PATH (or at RUFF_PATH), Stage 1
 * falls back to the pattern rules in python-check.ts.
 */
const RUFF = () => process.env.RUFF_PATH || 'ruff';
const TIMEOUT_MS = 15_000;

/**
 * Rules with few false positives. Security rules are Ruff's port of Bandit
 * (S), minus those that fire on ordinary code: assert (S101), random for
 * non-crypto use (S311), importing subprocess or pickle (S403, S404),
 * subprocess without a shell (S603, S607), password-looking names (S105-S107,
 * covered by the secrets scanner), try/except/pass (S110, S112), requests
 * without a timeout (S113), and SQL-looking strings (S608: it flags any
 * string that reads like SQL, even a message, so python-check.ts's rule,
 * which needs the string to reach execute() or text(), is used instead).
 */
const SELECT = ['E9', 'F821', 'F822', 'F823', 'F632', 'F601', 'F811', 'B006', 'B023', 'S'];
const IGNORE = ['S101', 'S311', 'S403', 'S404', 'S603', 'S607', 'S105', 'S106', 'S107', 'S110', 'S112', 'S113', 'S608'];

/** Problems that are bugs or exploitable as written: they send the file to the AI review. */
const ERRORS = new Set(['S102', 'S301', 'S307', 'S501', 'S506', 'S602', 'S605', 'S701', 'F821', 'F822', 'F823']);

const TITLES: Record<string, string> = {
  S102: 'exec() runs code built at runtime',
  S104: 'Server listens on every network interface',
  S108: 'Hard-coded temporary file path',
  S301: 'pickle can run code hidden in the data',
  S307: 'eval() runs code built at runtime',
  S324: 'Weak hash function',
  S501: 'TLS certificate checks turned off',
  S506: 'yaml.load can build arbitrary objects',
  S602: 'Shell command run with shell=True',
  S605: 'Command run through a shell',
  S701: 'Jinja2 autoescaping turned off',
  F821: 'Undefined name',
  F822: 'Undefined name in __all__',
  F823: 'Local variable used before it is assigned',
  F632: '"is" used to compare with a literal',
  F601: 'Dictionary key repeated',
  F811: 'Name redefined before it was used',
  B006: 'Mutable default argument',
  B023: 'Loop variable captured by a closure',
};

/** Pattern rules in python-check.ts that Ruff's syntax-tree rules replace when it runs. */
export const RUFF_REPLACES = new Set([
  'python/no-eval',
  'python/no-exec',
  'python/no-os-system',
  'python/subprocess-shell',
  'python/no-pickle',
  'python/yaml-load',
]);

export interface RuffMessage {
  code: string | null;
  message: string;
  location?: { row?: number; column?: number };
}

let available: boolean | null = null;

function ruffInstalled(): Promise<boolean> {
  if (available !== null) return Promise.resolve(available);
  return new Promise((resolve) => {
    execFile(RUFF(), ['--version'], { timeout: TIMEOUT_MS }, (err) => {
      available = !err;
      resolve(available);
    });
  });
}

/** Whether Ruff is installed on this server (for the settings page). */
export const ruffAvailable = () => ruffInstalled();

/** For tests: forget whether Ruff was found. */
export function resetRuffDetection() {
  available = null;
}

/** Runs Ruff on one file's code. Null when Ruff isn't installed or the run failed: callers fall back, never fail. */
export async function runRuff(code: string, filename: string, select = SELECT, ignore = IGNORE): Promise<RuffMessage[] | null> {
  if (!(await ruffInstalled())) return null;
  const dir = await mkdtemp(path.join(tmpdir(), 'ruff-'));
  const base = path.basename(filename);
  const file = path.join(dir, /\.pyi?$/i.test(base) ? base : 'snippet.py');
  try {
    await writeFile(file, code, 'utf8');
    const args = ['check', '--isolated', '--no-cache', '--exit-zero', '--output-format', 'json', '--select', select.join(',')];
    if (ignore.length) args.push('--ignore', ignore.join(','));
    args.push(file);
    return await new Promise<RuffMessage[] | null>((resolve) => {
      execFile(RUFF(), args, { timeout: TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }, (err, stdout) => {
        try {
          const parsed: unknown = JSON.parse(stdout || 'null');
          resolve(Array.isArray(parsed) ? (parsed as RuffMessage[]) : err ? null : []);
        } catch {
          resolve(null);
        }
      });
    });
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Ruff reports a syntax error with no code (newer versions) or as E999 (older ones). */
export function isSyntaxError(m: RuffMessage): boolean {
  return m.code == null || m.code === 'E999' || /^SyntaxError\b/.test(m.message);
}

/** Ruff's messages as Stage 1 Python findings. */
export function toPythonFindings(messages: RuffMessage[]): PythonFinding[] {
  return messages.slice(0, 40).map((m) => {
    const syntax = isSyntaxError(m);
    const code = syntax ? 'syntax-error' : m.code!;
    // Ruff says when a shell command is a fixed string ("seems safe"): worth a look, not a block.
    const safeShell = /seems safe/i.test(m.message);
    return {
      line: m.location?.row ?? 1,
      ruleId: `ruff/${code}`,
      title: syntax ? 'Syntax error' : (TITLES[code] ?? `Ruff ${code}`),
      message: m.message.replace(/^SyntaxError:\s*/, ''),
      severity: syntax || (ERRORS.has(code) && !safeShell) ? 'error' : 'warning',
    };
  });
}

/**
 * Ruff's findings for a Python file, or null when Ruff isn't available (the
 * caller keeps using the pattern rules alone).
 */
export async function runRuffCheck(code: string, filename: string): Promise<PythonFinding[] | null> {
  const messages = await runRuff(code, filename);
  return messages ? toPythonFindings(messages) : null;
}

/** Syntax errors in Python code, as "line N: message". Null when Ruff isn't available. */
export async function pythonSyntaxErrors(code: string, filename = 'fix.py'): Promise<string[] | null> {
  const messages = await runRuff(code, filename, ['E9'], []);
  if (!messages) return null;
  return messages
    .filter(isSyntaxError)
    .map((m) => `line ${m.location?.row ?? '?'}: ${m.message.replace(/^SyntaxError:\s*/, '')}`);
}

/**
 * Pattern-rule findings plus Ruff's. Where Ruff covers the same problem
 * (eval, exec, pickle, yaml.load, shell commands) its finding replaces the
 * pattern rule's: it can tell a method named eval from the built-in. Without
 * Ruff (null), the pattern rules stand alone.
 */
export function mergeRuffFindings(patterns: PythonFinding[], ruff: PythonFinding[] | null): PythonFinding[] {
  if (!ruff) return patterns;
  return [...patterns.filter((p) => !RUFF_REPLACES.has(p.ruleId)), ...ruff].sort((a, b) => a.line - b.line);
}
