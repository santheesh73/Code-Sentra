/**
 * Headers that tell the API whose request this is. The API limits requests by the browser's
 * address; without them every visitor would share one limit, the web server's own.
 *
 * Only the X-Forwarded-For entry this service's own proxy recorded is believed: whatever
 * stands before it, the browser may have written itself.
 */
export function clientAddressHeaders(
  incoming: Headers,
  config: { TRUSTED_PROXY_HOPS: number; PROXY_SECRET?: string },
): Record<string, string> {
  const hops = config.TRUSTED_PROXY_HOPS;
  if (hops < 1) return {};
  const client = incoming
    .get("x-forwarded-for")
    ?.split(",")
    .map((x) => x.trim())
    .filter(Boolean)
    .at(-hops);
  if (!client) return {};
  return {
    "x-forwarded-for": client,
    ...(config.PROXY_SECRET
      ? {
          "x-codesentra-client-ip": client,
          "x-codesentra-proxy-secret": config.PROXY_SECRET,
        }
      : {}),
  };
}
