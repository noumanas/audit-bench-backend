import { PatternFinding } from './types';

/** Languages with no linter in Stage 1 (JS/TS have ESLint + tsc, Python has python-check). */
const PATTERN_LANGUAGE = /\.(cs|cshtml|razor|vb|java|kt|kts|go|php|rb|rs|scala|swift)$/i;

const RULES: Array<Omit<PatternFinding, 'line'> & { pattern: RegExp }> = [
  {
    pattern: /AuthorizationLevel\.Anonymous/,
    ruleId: 'dotnet/anonymous-function',
    title: 'This endpoint can be called by anyone, with no key or login',
    message:
      'The Azure Function uses AuthorizationLevel.Anonymous, so anyone who finds the URL can call it. Use AuthorizationLevel.Function (or put it behind your login) unless it is meant to be public, and say so in a comment if it is.',
    severity: 'error',
  },
  {
    pattern: /\[AllowAnonymous\]/,
    ruleId: 'dotnet/allow-anonymous',
    title: 'This endpoint skips the login check',
    message: '[AllowAnonymous] turns off authentication for this endpoint. Confirm it is meant to be public.',
    severity: 'warning',
  },
  {
    pattern: /\b(int|long|short|decimal|double)\.Parse\s*\(\s*(req|request|query|Request)\b/,
    ruleId: 'dotnet/unchecked-parse',
    title: 'Request input parsed without checking it',
    message:
      'Parse throws on bad input and accepts any value, including negatives. Use TryParse, return 400 Bad Request when it fails, and check the value is in the allowed range — don’t silently fall back to a default.',
    severity: 'warning',
  },
  {
    pattern: /\bBinaryFormatter\b|TypeNameHandling\.(All|Auto|Objects)/,
    ruleId: 'dotnet/unsafe-deserialization',
    title: 'Unsafe deserialization',
    message:
      'BinaryFormatter and TypeNameHandling let the data choose which types to create, which can run attacker code. Use System.Text.Json with fixed types.',
    severity: 'error',
  },
  {
    pattern: /ServerCertificate(CustomValidation|Validation)Callback\s*=.*=>\s*true|InsecureSkipVerify\s*:\s*true/,
    ruleId: 'tls/validation-disabled',
    title: 'TLS certificate checks turned off',
    message: 'Accepting every certificate lets anyone on the network read or change the traffic. Remove the override.',
    severity: 'error',
  },
  {
    pattern: /catch\s*(\(\s*Exception[^)]*\))?\s*\{\s*\}/,
    ruleId: 'errors/swallowed-exception',
    title: 'Error silently ignored',
    message: 'An empty catch hides failures. Log the error, or handle the specific exception you expect.',
    severity: 'warning',
  },
];

const SQL_RULE: Omit<PatternFinding, 'line'> = {
  ruleId: 'sql/string-built-query',
  title: 'SQL query built by joining strings',
  message:
    'Values are pasted into the SQL text, so crafted input can change the query (SQL injection). Pass them as query parameters instead (for example SqlParameter / @name).',
  severity: 'error',
};

// A string literal, with any prefix that changes its meaning ($"" in C#, s"" in Scala).
const LITERAL = /(\$@|@\$|\$|@|\b[sf])?("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`)/g;

// The shape of a statement, not a keyword: "update" or "select" alone is an
// ordinary English word ("Please update your profile").
const TABLE = String.raw`[\w.[\]"\x60]+`;
const COLUMN = String.raw`(\*|[\w.]+\([^)]*\)|[\w.[\]"\x60*]+)(\s+AS\s+\w+)?`;
const SQL_STATEMENT = new RegExp(
  [
    String.raw`\bSELECT\s+(DISTINCT\s+|TOP\s+\d+\s+)?${COLUMN}(\s*,\s*${COLUMN})*\s+FROM\s+${TABLE}`,
    String.raw`\bINSERT\s+INTO\s+${TABLE}\s*(\(|VALUES\b|SELECT\b)`,
    String.raw`\bUPDATE\s+${TABLE}\s+SET\s+[\w.[\]"\x60]+\s*=`,
    String.raw`\bDELETE\s+FROM\s+${TABLE}(\s+WHERE\b|\s*;?\s*$)`,
    String.raw`\bMERGE\s+INTO\s+${TABLE}`,
  ].join('|'),
  'i',
);
// The rest of a query split over several strings, ending where a value goes:
// " WHERE id = " or " AND name = '". Upper case only, so " and " in a
// message isn't read as SQL.
const SQL_CLAUSE_OPEN = /(^|\s)(WHERE|AND|OR|SET|VALUES|HAVING)\b.*(=|<>|<|>|\bLIKE|\bIN\s*\(?)\s*'?\s*$/;

// Values placed inside the string itself.
const INTERPOLATION: Array<{ prefix?: RegExp; body: RegExp }> = [
  { prefix: /^(\$|\$@|@\$)$/, body: /\{[^}]+\}/ }, // C# $"...{id}"
  { prefix: /^s$/, body: /\$\{?[A-Za-z_]/ }, // Scala s"...$id"
  { body: /#\{[^}]+\}/ }, // Ruby "#{id}"
  { body: /\$\{?[A-Za-z_]/ }, // PHP, Kotlin, Groovy, Dart "$id" / "${id}" (not $1 placeholders)
  { body: /\\\([^)]+\)/ }, // Swift "\(id)"
];
const FORMAT_CALL = /\b(Sprintf|String\.format|string\.Format|String\.Format|format)\s*\(\s*$/;
const FORMAT_SLOT = /%[-+ 0#]*\d*[sdvqx]|\{\d+\}/;

/**
 * True when a line puts values into SQL text: a string holding SQL joined to
 * something that isn't a string, a SQL string with values interpolated, or a
 * SQL format string with value slots. Comments are removed first, so a
 * commented-out query doesn't count.
 */
export function buildsSqlFromValues(code: string, php = false): boolean {
  const join = php ? String.raw`\+|\.|&` : String.raw`\+|&`;
  const joinedToValue = new RegExp(String.raw`["'\x60]\s*(${join})\s*[A-Za-z_$@(]|[A-Za-z_\])]\s*(${join})\s*\$?@?["'\x60]`);
  for (const m of code.matchAll(LITERAL)) {
    const prefix = m[1] ?? '';
    const body = m[2].slice(1, -1);
    const isSql = SQL_STATEMENT.test(body) || SQL_CLAUSE_OPEN.test(body);
    if (!isSql) continue;
    if (joinedToValue.test(code)) return true;
    const statement = SQL_STATEMENT.test(body);
    if (statement && m[2][0] === '"' && INTERPOLATION.some((i) => (!i.prefix || i.prefix.test(prefix)) && i.body.test(body))) {
      // C#'s {..} only interpolates in a $"" string; plain "{0}" is a format slot, handled below.
      const csharpBraceOnly = /\{[^}]+\}/.test(body) && !/(#\{|\$\{?[A-Za-z_]|\\\()/.test(body);
      if (!csharpBraceOnly || /\$/.test(prefix)) return true;
    }
    if (statement && FORMAT_CALL.test(code.slice(0, m.index)) && FORMAT_SLOT.test(body)) return true;
  }
  return false;
}

/**
 * Each line with comments removed and strings kept. Handles line comments and block comments
 * (also across lines), and # comments for Ruby and PHP.
 */
export function withoutComments(lines: string[], hashComments: boolean): string[] {
  let inBlock = false;
  return lines.map((line) => {
    let out = '';
    let quote: string | null = null;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inBlock) {
        if (ch === '*' && line[i + 1] === '/') {
          inBlock = false;
          i++;
        }
        continue;
      }
      if (quote) {
        out += ch;
        if (ch === '\\' && quote !== '`') {
          out += line[i + 1] ?? '';
          i++;
        } else if (ch === quote) {
          quote = null;
        }
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        out += ch;
        continue;
      }
      if (ch === '/' && line[i + 1] === '/') break;
      if (ch === '/' && line[i + 1] === '*') {
        inBlock = true;
        i++;
        continue;
      }
      if (hashComments && ch === '#' && line[i + 1] !== '{') break;
      out += ch;
    }
    return out;
  });
}

/**
 * Line-level checks for languages Stage 1 has no linter for (C#, Java, Go,
 * PHP…): the handful of patterns that are almost always worth a finding on
 * their own, such as an anonymous endpoint or SQL built from strings. Free,
 * and reported whether or not the AI reviews the file. Comments are ignored.
 */
export function runPatternCheck(code: string, filename: string): PatternFinding[] {
  if (!PATTERN_LANGUAGE.test(filename)) return [];
  const hash = /\.(rb|php)$/i.test(filename);
  const php = /\.php$/i.test(filename);
  const findings: PatternFinding[] = [];
  withoutComments(code.split('\n'), hash).forEach((line, i) => {
    for (const { pattern, ...rule } of RULES) {
      if (pattern.test(line)) findings.push({ ...rule, line: i + 1 });
    }
    if (buildsSqlFromValues(line, php)) findings.push({ ...SQL_RULE, line: i + 1 });
  });
  return findings;
}
