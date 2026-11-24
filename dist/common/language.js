"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ANALYZABLE_EXTENSIONS = void 0;
exports.fileTypeKey = fileTypeKey;
exports.detectLanguage = detectLanguage;
exports.isReviewablePath = isReviewablePath;
const EXTENSION_MAP = {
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
function fileTypeKey(path) {
    const base = (path.split('/').pop() ?? '').toLowerCase();
    if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile'))
        return 'dockerfile';
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1) : '';
}
function detectLanguage(filename) {
    return EXTENSION_MAP[fileTypeKey(filename)];
}
function isReviewablePath(path) {
    return exports.ANALYZABLE_EXTENSIONS.has(fileTypeKey(path));
}
exports.ANALYZABLE_EXTENSIONS = new Set(Object.keys(EXTENSION_MAP));
//# sourceMappingURL=language.js.map