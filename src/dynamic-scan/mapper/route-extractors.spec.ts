import {
  extractExpressRoutes,
  extractNestRoutes,
  extractNextRoutes,
  extractRoutes,
} from './route-extractors';

describe('extractExpressRoutes', () => {
  const content = [
    "const router = express.Router();", // line 1
    "router.get('/orders', listOrders);", // line 2
    "router.post('/orders', createOrder);", // line 3
    "app.all('/health', health);", // line 4
    "axios.get('https://api.other.io/x');", // line 5 — not a route
  ].join('\n');

  it('finds method + path + line and skips HTTP-client calls', () => {
    const routes = extractExpressRoutes({ path: 'src/routes.ts', content });
    expect(routes).toHaveLength(3);
    expect(routes[0]).toMatchObject({ method: 'GET', pattern: '/orders', line: 2, framework: 'express' });
    expect(routes[1]).toMatchObject({ method: 'POST', pattern: '/orders', line: 3 });
    expect(routes[2]).toMatchObject({ method: 'ANY', pattern: '/health', line: 4 });
  });

  it('skips relative HTTP-client calls, not just absolute ones', () => {
    const routes = extractExpressRoutes({ path: 'src/client.ts', content: "axios.get('/api/orders')\nrouter.get('/api/orders', h)" });
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({ pattern: '/api/orders' });
  });
});

describe('extractNestRoutes', () => {
  const content = [
    "@Controller('orders')", // line 1
    'export class OrdersController {', // 2
    '  @Get(":id")', // 3
    '  findOne(@Param("id") id: string) {}', // 4
    '  @Post()', // 5
    '  create() {}', // 6
    '}', // 7
  ].join('\n');

  it('joins the controller prefix with each method and records the line + handler', () => {
    const routes = extractNestRoutes({ path: 'orders.controller.ts', content });
    expect(routes).toEqual([
      expect.objectContaining({ method: 'GET', pattern: '/orders/:id', line: 3, handler: 'findOne', framework: 'nest' }),
      expect.objectContaining({ method: 'POST', pattern: '/orders', line: 5, handler: 'create' }),
    ]);
  });

  it('uses each controller’s own prefix when a file holds more than one', () => {
    const two = [
      "@Controller('users')",
      'class U { @Get() list(){} }',
      "@Controller('orders')",
      'class O { @Get(":id") one(){} }',
    ].join('\n');
    const routes = extractNestRoutes({ path: 'multi.ts', content: two });
    expect(routes.map((r) => r.pattern)).toEqual(['/users', '/orders/:id']);
  });
});

describe('extractNextRoutes', () => {
  it('derives an app-router API route and its methods from the file path', () => {
    const routes = extractNextRoutes({
      path: 'app/api/orders/[id]/route.ts',
      content: 'export async function GET() {}\nexport async function DELETE() {}',
    });
    expect(routes).toEqual([
      expect.objectContaining({ method: 'GET', pattern: '/api/orders/:id', framework: 'next' }),
      expect.objectContaining({ method: 'DELETE', pattern: '/api/orders/:id' }),
    ]);
  });

  it('handles catch-all segments and route groups, and treats a page as a GET', () => {
    expect(extractNextRoutes({ path: 'app/(shop)/files/[...path]/route.ts', content: 'export function GET(){}' })[0]).toMatchObject(
      { pattern: '/files/*', method: 'GET' },
    );
    expect(extractNextRoutes({ path: 'app/dashboard/page.tsx', content: 'export default function Page(){}' })[0]).toMatchObject(
      { pattern: '/dashboard', method: 'GET' },
    );
  });

  it('maps root routes (app/page.tsx, app/route.ts) to "/"', () => {
    expect(extractNextRoutes({ path: 'app/page.tsx', content: 'export default function P(){}' })[0]).toMatchObject({
      pattern: '/',
      method: 'GET',
    });
    expect(extractNextRoutes({ path: 'src/app/route.ts', content: 'export function GET(){}' })[0]).toMatchObject({
      pattern: '/',
      method: 'GET',
    });
  });

  it('maps optional catch-all [[...slug]] to a wildcard', () => {
    const [route] = extractNextRoutes({ path: 'app/docs/[[...slug]]/route.ts', content: 'export function GET(){}' });
    expect(route.pattern).toBe('/docs/*');
  });

  it('supports the pages/api router', () => {
    expect(extractNextRoutes({ path: 'pages/api/users/[id].ts', content: '' })[0]).toMatchObject({
      pattern: '/api/users/:id',
      method: 'ANY',
    });
  });
});

describe('extractRoutes', () => {
  it('chooses the right extractor per file and skips non-source files', () => {
    const routes = extractRoutes([
      { path: 'app/api/health/route.ts', content: 'export function GET(){}' },
      { path: 'src/orders.controller.ts', content: "@Controller('orders')\n@Get()\nlist(){}" },
      { path: 'src/legacy.ts', content: "app.get('/legacy', h)" },
      { path: 'README.md', content: "app.get('/not-a-route', h)" },
    ]);
    expect(routes.map((r) => r.pattern).sort()).toEqual(['/api/health', '/legacy', '/orders']);
  });
});
