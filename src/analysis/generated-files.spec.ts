import { classifyNonAuthored } from './generated-files';

// Reported on a review of this repository: committed dist/ files were each sent to the AI.
describe('classifyNonAuthored: build output', () => {
  it('skips compiled output in the usual output folders', () => {
    expect(classifyNonAuthored('dist/analytics/analytics.service.js')).toBe('generated');
    expect(classifyNonAuthored('dist/analytics/analytics.service.d.ts')).toBe('generated');
    expect(classifyNonAuthored('apps/web/.next/server/page.js')).toBe('generated');
    expect(classifyNonAuthored('packages/ui/build/index.d.ts')).toBe('generated');
  });

  it('recognises TypeScript and webpack output wherever it was committed', () => {
    const tsc = '"use strict";\nvar __decorate = (this && this.__decorate) || function (decorators, target) {';
    expect(classifyNonAuthored('server/app.js', tsc)).toBe('generated');
    expect(classifyNonAuthored('lib/x.js', '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });')).toBe('generated');
    expect(classifyNonAuthored('public/bundle.js', '/******/ (() => { // webpackBootstrap')).toBe('generated');
  });

  it('still reviews hand-written code in lib/, build scripts and type declarations elsewhere', () => {
    expect(classifyNonAuthored('lib/utils.js', 'export function add(a, b) { return a + b; }')).toBeNull();
    expect(classifyNonAuthored('build/release.js', "const fs = require('fs');")).toBeNull();
    expect(classifyNonAuthored('src/types/global.d.ts')).toBeNull();
    expect(classifyNonAuthored('src/analytics/analytics.service.ts', 'Object.defineProperty(exports, "__esModule", { value: true });')).toBeNull();
  });
});
