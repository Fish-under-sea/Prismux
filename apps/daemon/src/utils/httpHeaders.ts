/**
 * Strips authentication/cookie headers when following cross-origin HTTP redirects
 * so bearer tokens or cookies are never leaked to third-party mirrors or CDNs.
 */
export function stripSensitiveRedirectHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "cookie" || lower === "proxy-authorization") {
      continue;
    }
    out[key] = value;
  }
  return out;
}
