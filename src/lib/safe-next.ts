/**
 * Where to go after signing in. Only same-site paths are allowed: anything that
 * resolves to another origin (`//evil.com`, `/\evil.com`, `https://…`) falls back to "/".
 */
export function safeNext(next: string | null | undefined, origin: string): string {
  if (!next || !next.startsWith("/") || next.includes("\\")) return "/";
  try {
    const u = new URL(next, origin);
    return u.origin === origin ? `${u.pathname}${u.search}${u.hash}` : "/";
  } catch {
    return "/";
  }
}
