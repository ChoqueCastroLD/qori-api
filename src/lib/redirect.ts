/**
 * A path on our own site to go back to after signing in, or null. Rejects
 * anything a browser could read as another origin ("//evil.com", "/\evil.com",
 * "https:...") so the login can't be used to send people to a phishing page.
 */
export function safeNext(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 300) return null;
  if (!/^\/(?![/\\])[\w\-./?=&%:~+,@#]*$/.test(raw)) return null;
  if (/%(?:2f|5c|0d|0a|00)/i.test(raw.slice(0, 8)) || raw.startsWith("/api/")) return null;
  return raw;
}
