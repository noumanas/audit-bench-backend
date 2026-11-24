const EXTENSION_MAP: Record<string, string> = {
  ts: 'TypeScript',
  tsx: 'TypeScript (React)',
  js: 'JavaScript',
  jsx: 'JavaScript (React)',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  py: 'Python',
  rb: 'Ruby',
  go: 'Go',
  java: 'Java',
  kt: 'Kotlin',
  php: 'PHP',
  cs: 'C#',
  cshtml: 'Razor (C#)',
  razor: 'Razor (C#)',
  vb: 'Visual Basic',
  fs: 'F#',
  swift: 'Swift',
  scala: 'Scala',
  c: 'C',
  cpp: 'C++',
  h: 'C/C++ header',
  rs: 'Rust',
  sql: 'SQL',
  prisma: 'Prisma schema',
  yml: 'YAML',
  yaml: 'YAML',
  json: 'JSON',
  tf: 'Terraform',
  tfvars: 'Terraform variables',
  dockerfile: 'Dockerfile',
};

/**
 * The file's type key: its extension, read from the file name only (a dot
 * in a folder name doesn't count), with Dockerfiles recognised by name
 * ("Dockerfile", "Dockerfile.prod", "api.dockerfile").
 */
export function fileTypeKey(path: string): string {
  const base = (path.split('/').pop() ?? '').toLowerCase();
  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile')) return 'dockerfile';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1) : '';
}

export function detectLanguage(filename: string): string | undefined {
  return EXTENSION_MAP[fileTypeKey(filename)];
}

/** Whether a file is worth reviewing at all (source, config or infrastructure code). */
export function isReviewablePath(path: string): boolean {
  return ANALYZABLE_EXTENSIONS.has(fileTypeKey(path));
}

/** File extensions worth sending to the LLM for review. */
export const ANALYZABLE_EXTENSIONS = new Set(Object.keys(EXTENSION_MAP));
