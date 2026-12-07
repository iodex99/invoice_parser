/** Is `href` the section the operator is in? "/admin" matches only itself; others match their sub-pages too. */
export function isActive(pathname: string, href: string): boolean {
  const p = pathname.replace(/\/+$/, "") || "/";
  if (href === "/admin") return p === "/admin";
  return p === href || p.startsWith(`${href}/`);
}
