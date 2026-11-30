import { PythonFinding } from './types';

const PYTHON_FILENAME = /\.(py|pyi)$/i;

interface PythonRule {
  /** Tested against the line with comments removed and string contents blanked (see codeOnly), unless `raw`. */
  pattern: RegExp;
  /** A match here clears the hit: the safe form of the same call. */
  unless?: RegExp;
  /** Test the line as written: for rules about string contents (hardcoded secrets). */
  raw?: boolean;
  ruleId: string;
  title: string;
  message: string;
  severity: 'warning' | 'error';
}

// Rules match calls, not words. `model.eval()` (PyTorch), `df.eval()` (pandas)
// and `self.exec()` are methods, not the eval/exec built-ins, so the built-in
// rules require the name not to follow a dot or another identifier character.
// A call whose argument is a fixed string literal (`os.system("clear")`) has
// no input to inject, so it is not flagged either.
const RULES: PythonRule[] = [
  {
    pattern: /(?<![.\w])eval\s*\(/,
    ruleId: 'python/no-eval',
    title: 'eval() runs code built at runtime',
    message: 'The eval() built-in executes any Python expression it is given. If any part of the input can come from a user, it can run arbitrary code. Use ast.literal_eval() for literals, or parse the input explicitly.',
    severity: 'error',
  },
  {
    pattern: /(?<![.\w])exec\s*\(/,
    ruleId: 'python/no-exec',
    title: 'exec() runs code built at runtime',
    message: 'The exec() built-in executes any Python code it is given. If any part of the input can come from a user, it can run arbitrary code.',
    severity: 'error',
  },
  {
    pattern: /\bos\.system\s*\(/,
    unless: /\bos\.system\s*\(\s*""\s*\)/,
    ruleId: 'python/no-os-system',
    title: 'Shell command built from a variable',
    message: 'os.system() passes its argument to the shell, so a value containing shell characters can run extra commands. Use subprocess.run() with a list of arguments instead.',
    severity: 'error',
  },
  {
    pattern: /\bsubprocess\.(call|run|Popen|check_call|check_output)\s*\(.*\bshell\s*=\s*True/,
    unless: /\bsubprocess\.\w+\s*\(\s*""\s*,/,
    ruleId: 'python/subprocess-shell',
    title: 'subprocess called with shell=True on a variable command',
    message: 'With shell=True the command is run by the shell, so a value containing shell characters can run extra commands. Pass a list of arguments and drop shell=True.',
    severity: 'error',
  },
  {
    pattern: /\bpickle\.(loads|load)\s*\(/,
    ruleId: 'python/no-pickle',
    title: 'pickle can run code while loading',
    message: 'Unpickling can execute code embedded in the data. Only load pickle data you created yourself; use JSON for anything that crosses a trust boundary.',
    severity: 'error',
  },
  {
    pattern: /\byaml\.load\s*\(/,
    unless: /Loader\s*=\s*(yaml\.)?(C?SafeLoader|BaseLoader)\b/,
    ruleId: 'python/yaml-load',
    title: 'yaml.load() without a safe loader',
    message: 'yaml.load() with the default or full loader can build arbitrary Python objects. Use yaml.safe_load(), or pass Loader=yaml.SafeLoader.',
    severity: 'error',
  },
  {
    // execute(f"...{x}"), execute("..." % x), execute("...".format(x)), execute("..." + x),
    // and the same through SQLAlchemy's text(). A parameterized call such as
    // execute("... %s", (x,)) is the safe form and doesn't match.
    pattern:
      /(\.(execute|executemany|executescript|raw)|(?<![.\w])text|\b(sa|sqlalchemy)\.text)\s*\(\s*([rR]?[fF][rR]?"|""\s*(%|\.format\s*\(|\+))/,
    ruleId: 'python/sql-string-build',
    title: 'SQL query built with string formatting',
    message: 'The query text is assembled from values with an f-string, % or .format(). If any value comes from a user, this is SQL injection. Pass values as query parameters instead.',
    severity: 'warning',
  },
  {
    pattern: /\bFastAPI\s*\(.*\bdebug\s*=\s*True/,
    ruleId: 'fastapi/debug-mode',
    title: 'FastAPI debug mode enabled',
    message: 'Debug mode returns stack traces to clients. Disable it outside local development.',
    severity: 'error',
  },
  {
    pattern: /\buvicorn\.run\s*\(.*\breload\s*=\s*True/,
    ruleId: 'fastapi/reload-mode',
    title: 'Uvicorn auto-reload enabled',
    message: 'reload=True is meant for local development. Do not run Uvicorn with it in production.',
    severity: 'warning',
  },
  {
    pattern: /\bcreate_engine\s*\(.*\becho\s*=\s*True/,
    ruleId: 'python/sqlalchemy-config',
    title: 'SQLAlchemy echo=True logs every query',
    message: 'echo=True writes every SQL statement to the log, which can include customer data. Turn it off outside local development.',
    severity: 'warning',
  },
  {
    pattern: /\bsecrets?\s*=\s*['"][^'"]{8,}['"]/i,
    raw: true,
    ruleId: 'python/hardcoded-secret',
    title: 'Possible hardcoded secret',
    message: 'Possible hardcoded secret or token.',
    severity: 'error',
  },
  {
    pattern: /\b(password|token|secret|api_key|apikey)\s*=\s*['"][^'"]{8,}['"]/i,
    raw: true,
    ruleId: 'python/hardcoded-credential',
    title: 'Possible hardcoded credential',
    message: 'Possible hardcoded credential.',
    severity: 'error',
  },
];

/**
 * Each line with comments removed and string contents blanked, keeping the
 * quotes: `run(f"rm {x}")  # eval(y)` becomes `run(f"")`. Strings normalize
 * to double quotes, and a string still open at the end of a line (a
 * triple-quoted block) leaves just its opening quote. Docstrings and
 * comments that mention eval() or os.system() therefore never match a rule.
 */
type Quote = '"' | "'" | '"""' | "'''";

export function codeOnly(lines: string[]): string[] {
  let open: Quote | null = null;
  return lines.map((line) => {
    let out = '';
    let i = 0;
    while (i < line.length) {
      if (open) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line.startsWith(open, i)) {
          out += '"';
          i += open.length;
          open = null;
          continue;
        }
        i++;
        continue;
      }
      const ch = line[i];
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        const triple = line.startsWith(ch.repeat(3), i);
        open = (triple ? ch.repeat(3) : ch) as Quote;
        out += '"';
        i += triple ? 3 : 1;
        continue;
      }
      out += ch;
      i++;
    }
    // A single-quoted string can't span lines; only a triple-quoted one stays open.
    if (open === '"' || open === "'") open = null;
    return out;
  });
}

export function runPythonCheck(code: string, filename: string): PythonFinding[] {
  if (!PYTHON_FILENAME.test(filename)) return [];

  const lines = code.split('\n');
  const stripped = codeOnly(lines);
  const findings: PythonFinding[] = [];

  for (let i = 0; i < lines.length; i++) {
    for (const rule of RULES) {
      const text = rule.raw ? lines[i] : stripped[i];
      if (!rule.pattern.test(text)) continue;
      if (rule.unless?.test(text)) continue;
      findings.push({
        line: i + 1,
        ruleId: rule.ruleId,
        title: rule.title,
        message: rule.message,
        severity: rule.severity,
      });
    }
  }

  return findings;
}
