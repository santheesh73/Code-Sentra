import "server-only";
import { loadConfig } from "@codesentra/config";
import { cookies, headers } from "next/headers";
import type { Me } from "./api";
import { clientAddressHeaders } from "./client-address";

let cached: ReturnType<typeof loadConfig<"web">> | null = null;
export function webConfig() {
  cached ??= loadConfig("web");
  return cached;
}

/** For server-side reads: they count against the visitor's rate limit, not the web server's. */
export async function forwardedClient(): Promise<Record<string, string>> {
  return clientAddressHeaders(await headers(), webConfig());
}

/** Server-side read of the signed-in user, forwarding only the session cookie. */
export async function getMe(): Promise<Me | null> {
  const jar = await cookies();
  const session = jar.get("cs_session");
  if (!session) return null;
  const res = await fetch(new URL("/v1/me", webConfig().API_INTERNAL_URL), {
    headers: { cookie: `cs_session=${session.value}`, ...(await forwardedClient()) },
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`API /v1/me returned ${res.status}`);
  return (await res.json()) as Me;
}
