"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.runStage1 = runStage1;
const function_splitter_1 = require("./function-splitter");
const eslint_check_1 = require("./eslint-check");
const typescript_check_1 = require("./typescript-check");
const prettier_check_1 = require("./prettier-check");
const semgrep_check_1 = require("./semgrep-check");
const risk_scorer_1 = require("./risk-scorer");
const python_check_1 = require("./python-check");
const ruff_check_1 = require("./ruff-check");
const pattern_check_1 = require("./pattern-check");
const iac_check_1 = require("./iac-check");
const block_splitter_1 = require("./block-splitter");
const review_thresholds_1 = require("../../common/review-thresholds");
const ANALYZABLE_BY_AST = /\.(ts|tsx|js|jsx|mjs|cjs)$/i;
const PYTHON_FILE = /\.(py|pyi)$/i;
async function runStage1(code, filename, thresholds = review_thresholds_1.DEFAULT_THRESHOLDS) {
    const isCode = ANALYZABLE_BY_AST.test(filename);
    const isPython = PYTHON_FILE.test(filename);
    const on = (tool) => (0, review_thresholds_1.toolEnabled)(thresholds, tool);
    const lint = isCode && on('eslint') ? (0, eslint_check_1.runEslint)(code, filename) : [];
    const python = isPython ? await pythonFindings(code, filename, on('python-rules'), on('ruff')) : [];
    const patterns = [
        ...(on('language-rules') ? (0, pattern_check_1.runPatternCheck)(code, filename) : []),
        ...(on('iac') ? (0, iac_check_1.runIacCheck)(code, filename) : []),
    ];
    const tsDiagnostics = on('typescript') ? (0, typescript_check_1.runTypeScriptCheck)(code, filename) : [];
    const { formatted, skipped: formattingSkipped } = await (0, prettier_check_1.checkFormatting)(code, filename);
    const semgrep = on('semgrep')
        ? await (0, semgrep_check_1.runSemgrep)(code, filename)
        : { skipped: true, reason: 'Semgrep is switched off in this team’s review settings' };
    const functions = isCode ? (0, function_splitter_1.splitFunctions)(code, filename) : (0, block_splitter_1.splitBlockFunctions)(code, filename);
    const riskyFunctions = (0, risk_scorer_1.selectRiskyFunctions)(functions, lint, filename, thresholds);
    const semgrepFlagged = !semgrep.skipped && semgrep.findings.length > 0;
    const pythonFlagged = python.some((p) => p.severity === 'error');
    const patternFlagged = patterns.some((p) => p.severity === 'error');
    return {
        lint,
        python,
        patterns,
        tsDiagnostics,
        formatted,
        formattingSkipped,
        semgrep,
        functions,
        riskyFunctions,
        clean: riskyFunctions.length === 0 && tsDiagnostics.length === 0 && !semgrepFlagged && !pythonFlagged && !patternFlagged,
    };
}
async function pythonFindings(code, filename, rules, ruff) {
    const patterns = rules ? (0, python_check_1.runPythonCheck)(code, filename) : [];
    return (0, ruff_check_1.mergeRuffFindings)(patterns, ruff ? await (0, ruff_check_1.runRuffCheck)(code, filename) : null);
}
//# sourceMappingURL=run-stage1.js.map