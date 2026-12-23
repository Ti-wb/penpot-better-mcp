// One canonical site root for workspace navigation, login, API calls and the MCP relay.
export function siteRoot(input: string): string {
  const site = new URL(input);
  if (
    site.username ||
    site.password ||
    site.search ||
    site.hash ||
    (site.protocol !== 'https:' &&
      !(site.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(site.hostname))) ||
    !/^\/[A-Za-z0-9_~.\/-]*$/.test(site.pathname) ||
    site.pathname.includes('//')
  ) {
    throw new Error('Use an HTTPS Penpot site URL with an optional subpath. HTTP is only allowed on loopback.');
  }
  return site.origin + (site.pathname === '/' ? '' : site.pathname.replace(/\/$/, '') + '/');
}

export function siteUrl(base: string, relative: string) {
  return new URL(relative, base.endsWith('/') ? base : base + '/');
}
