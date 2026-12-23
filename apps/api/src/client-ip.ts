import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";

export const PROXY_SECRET_HEADER = "x-codesentra-proxy-secret";
export const CLIENT_IP_HEADER = "x-codesentra-client-ip";

const digest = (v: string) => createHash("sha256").update(v).digest();

/**
 * The caller's address, for rate limits (ADR 0038). The web app's proxy states the browser's
 * address and proves itself with the shared secret. Without that proof the address is the one
 * the trusted proxies in front of the API recorded (`req.ip`), never one the caller wrote.
 */
export function clientIp(secret: string | undefined): (req: FastifyRequest) => string {
  const expected = secret ? digest(secret) : null;
  return (req) => {
    const given = req.headers[PROXY_SECRET_HEADER];
    const ip = req.headers[CLIENT_IP_HEADER];
    if (expected && typeof given === "string" && typeof ip === "string" && ip)
      if (timingSafeEqual(digest(given), expected)) return ip;
    return req.ip;
  };
}
