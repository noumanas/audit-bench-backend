import { RouteEntry, matchRoute, matchScore, pathnameOf, splitPath } from './route-table';

const route = (over: Partial<RouteEntry>): RouteEntry => ({
  method: 'GET',
  pattern: '/',
  file: 'f.ts',
  line: 1,
  framework: 'express',
  ...over,
});

describe('splitPath / pathnameOf', () => {
  it('splits paths and ignores trailing slashes', () => {
    expect(splitPath('/')).toEqual([]);
    expect(splitPath('/api/orders/')).toEqual(['api', 'orders']);
  });
  it('takes the pathname from a full URL or a bare path', () => {
    expect(pathnameOf('https://staging.acme.io/api/orders?id=1')).toBe('/api/orders');
    expect(pathnameOf('/api/orders?id=1')).toBe('/api/orders');
    expect(pathnameOf('api/orders')).toBe('/api/orders');
  });
});

describe('matchScore', () => {
  it('matches static and param segments, and scores static higher', () => {
    expect(matchScore('/api/orders/:id', '/api/orders/42')).toBe(3 + 3 + 1);
    expect(matchScore('/api/orders/:id', '/api/orders')).toBeNull();
    expect(matchScore('/api/orders', '/api/orders/42')).toBeNull();
  });
  it('treats * as a catch-all for the rest of the path', () => {
    expect(matchScore('/files/*', '/files/a/b/c')).toBe(3);
    expect(matchScore('/files/*', '/files')).toBe(3);
  });
});

describe('matchRoute', () => {
  const routes = [
    route({ method: 'GET', pattern: '/api/orders' }),
    route({ method: 'GET', pattern: '/api/orders/:id', file: 'byId.ts' }),
    route({ method: 'POST', pattern: '/api/orders', file: 'create.ts' }),
    route({ method: 'ANY', pattern: '/api/*', file: 'catchall.ts' }),
  ];

  it('picks the most specific route for the method', () => {
    expect(matchRoute(routes, 'GET', '/api/orders/42')?.file).toBe('byId.ts');
    expect(matchRoute(routes, 'POST', 'https://x.io/api/orders')?.file).toBe('create.ts');
  });

  it('prefers a method-specific route over an ANY catch-all', () => {
    expect(matchRoute(routes, 'GET', '/api/orders')?.pattern).toBe('/api/orders');
  });

  it('falls back to the catch-all when nothing else matches the method/path', () => {
    expect(matchRoute(routes, 'DELETE', '/api/widgets')?.file).toBe('catchall.ts');
  });

  it('returns null when nothing matches', () => {
    expect(matchRoute(routes, 'GET', '/healthz')).toBeNull();
  });
});
