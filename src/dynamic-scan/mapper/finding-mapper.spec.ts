import { SourceFile } from './route-extractors';
import { ChangedFile, describeLocation, mapFindings } from './finding-mapper';

const files: SourceFile[] = [
  {
    path: 'src/orders.controller.ts',
    content: ["@Controller('api/orders')", 'class C {', '  @Get(":id")', '  findOne() {}', '}'].join('\n'),
  },
  { path: 'app/api/health/route.ts', content: 'export function GET(){}' },
];

describe('mapFindings', () => {
  it('maps an exploited URL to its handler file and line', () => {
    const [mapped] = mapFindings([{ url: 'https://staging.acme.io/api/orders/42', method: 'GET' }], files);
    expect(mapped.confidence).toBe('exact');
    expect(mapped.route).toMatchObject({ file: 'src/orders.controller.ts', line: 3, pattern: '/api/orders/:id' });
  });

  it('flags a finding whose handler the PR changed', () => {
    const changed: ChangedFile[] = [{ path: 'src/orders.controller.ts', ranges: [{ start: 1, end: 4 }] }];
    const [mapped] = mapFindings([{ url: '/api/orders/42', method: 'GET' }], files, changed);
    expect(mapped.inChangedFile).toBe(true);
    expect(mapped.introducedByPr).toBe(true);
    expect(describeLocation(mapped)).toContain('changed in this PR');
  });

  it('counts a change inside the handler body, not only on the decorator line', () => {
    // Route decorator is on line 3; the change is on line 4 (the handler body).
    const changed: ChangedFile[] = [{ path: 'src/orders.controller.ts', ranges: [{ start: 4, end: 4 }] }];
    const [mapped] = mapFindings([{ url: '/api/orders/42', method: 'GET' }], files, changed);
    expect(mapped.introducedByPr).toBe(true);
  });

  it('separates "file touched" from "handler line changed"', () => {
    const changed: ChangedFile[] = [{ path: 'src/orders.controller.ts', ranges: [{ start: 50, end: 60 }] }];
    const [mapped] = mapFindings([{ url: '/api/orders/42', method: 'GET' }], files, changed);
    expect(mapped.inChangedFile).toBe(true);
    expect(mapped.introducedByPr).toBe(false);
    expect(describeLocation(mapped)).toContain('touches the file');
  });

  it('reports no route when nothing matches, without crashing', () => {
    const [mapped] = mapFindings([{ url: '/nope', method: 'GET' }], files);
    expect(mapped.confidence).toBe('none');
    expect(mapped.route).toBeNull();
    expect(describeLocation(mapped)).toContain('No matching route');
  });

  it('is not fooled into "introduced by PR" when the file is unchanged', () => {
    const changed: ChangedFile[] = [{ path: 'other.ts', ranges: [{ start: 1, end: 9 }] }];
    const [mapped] = mapFindings([{ url: '/api/orders/1', method: 'GET' }], files, changed);
    expect(mapped.inChangedFile).toBe(false);
    expect(mapped.introducedByPr).toBe(false);
  });
});
