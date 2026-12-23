import { describe, expect, it } from "vitest";
import { clientAddressHeaders } from "./client-address";

const from = (xff: string | null) => new Headers(xff ? { "x-forwarded-for": xff } : {});
const one = { TRUSTED_PROXY_HOPS: 1 };

describe("clientAddressHeaders", () => {
  it("takes the address the nearest proxy recorded, not what the browser wrote", () => {
    expect(clientAddressHeaders(from("1.1.1.1, 203.0.113.7"), one)).toEqual({
      "x-forwarded-for": "203.0.113.7",
    });
    expect(
      clientAddressHeaders(from("1.1.1.1, 203.0.113.7, 10.0.0.2"), { TRUSTED_PROXY_HOPS: 2 }),
    ).toEqual({ "x-forwarded-for": "203.0.113.7" });
  });

  it("proves itself to the API when a secret is shared", () => {
    expect(clientAddressHeaders(from("203.0.113.7"), { ...one, PROXY_SECRET: "s" })).toEqual({
      "x-forwarded-for": "203.0.113.7",
      "x-codesentra-client-ip": "203.0.113.7",
      "x-codesentra-proxy-secret": "s",
    });
  });

  it("states nothing it does not know", () => {
    expect(clientAddressHeaders(from(null), one)).toEqual({});
    expect(clientAddressHeaders(from("203.0.113.7"), { TRUSTED_PROXY_HOPS: 2 })).toEqual({});
    expect(clientAddressHeaders(from("203.0.113.7"), { TRUSTED_PROXY_HOPS: 0 })).toEqual({});
  });
});
