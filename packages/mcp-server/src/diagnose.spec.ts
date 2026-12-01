import { describe as say, diagnoseResponse, diagnoseTransport } from "./diagnose";
import { TransportError } from "./http";

const API = "https://trace.home.arpa:8443/trace-api";
const transport = (code: string) => diagnoseTransport(new TransportError("x", code, API), API, false);

describe("telling failures apart", () => {
  it("a name that does not resolve is a DNS problem", () => {
    expect(transport("ENOTFOUND")).toMatchObject({ kind: "dns" });
    expect(transport("ENOTFOUND").summary).toContain("trace.home.arpa:8443");
  });

  it("nothing answering is a network problem — and says where a container install's API actually is", () => {
    for (const code of ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH"]) expect(transport(code).kind).toBe("network");
    expect(transport("ECONNREFUSED").advice).toContain("/trace-api");
    expect(transport("ECONNREFUSED").advice).toContain("4000");
  });

  it("an untrusted certificate is a TLS problem, and the advice depends on whether an authority was supplied", () => {
    for (const code of ["SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"]) expect(transport(code).kind).toBe("tls");
    expect(transport("SELF_SIGNED_CERT_IN_CHAIN").advice).toMatch(/was made without it.*Connect again.*carries the certificate/);
    expect(diagnoseTransport(new TransportError("x", "SELF_SIGNED_CERT_IN_CHAIN", API), API, true).advice).toMatch(/does not match what the server presents now/);
  });

  it("a certificate for another name, or outside its dates, is said to be exactly that", () => {
    expect(transport("ERR_TLS_CERT_ALTNAME_INVALID")).toMatchObject({ kind: "tls", summary: expect.stringContaining("different name") });
    expect(transport("CERT_HAS_EXPIRED")).toMatchObject({ kind: "tls", advice: expect.stringContaining("clock") });
  });

  it("never advises turning verification off", () => {
    for (const code of ["SELF_SIGNED_CERT_IN_CHAIN", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "ECONNREFUSED", "ENOTFOUND"]) {
      expect(say(transport(code))).not.toMatch(/reject|insecure|disable|NODE_TLS/i);
    }
  });

  it("reads a cause's code off the platform's own fetch errors too", () => {
    const failed = Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    expect(diagnoseTransport(failed, "http://localhost:4000", false).kind).toBe("network");
    expect(say(diagnoseTransport(failed, "http://localhost:4000", false))).not.toBe("fetch failed");
  });

  it("an answer that is not TRACE's API is a routing problem", () => {
    expect(diagnoseResponse(404, null, API, "text/html")).toMatchObject({ kind: "routing", advice: expect.stringContaining("/trace-api") });
    expect(diagnoseResponse(200, null, API, "text/html").kind).toBe("routing");
    // TRACE's own "not found" is not a routing problem: it is an answer.
    expect(diagnoseResponse(404, { message: "Device not found" }, API, "application/json").kind).not.toBe("routing");
  });

  it("a refused token says which refusal it was", () => {
    expect(diagnoseResponse(401, { code: "TOKEN_NOT_RECOGNIZED" }, API, "application/json")).toMatchObject({ kind: "authentication", advice: expect.stringContaining("belongs to one TRACE installation") });
    expect(diagnoseResponse(401, { code: "TOKEN_REVOKED" }, API, "application/json").summary).toMatch(/revoked/);
    expect(diagnoseResponse(401, { code: "TOKEN_EXPIRED" }, API, "application/json").summary).toMatch(/expired/);
    expect(diagnoseResponse(401, { code: "AUTH_REQUIRED" }, API, "application/json").summary).toMatch(/not given a token/);
    // An older TRACE gives no code: still an authentication problem, still actionable.
    expect(diagnoseResponse(401, { message: "Not authenticated" }, API, "application/json").kind).toBe("authentication");
  });

  it("being known but not allowed is authorization, in TRACE's own words", () => {
    expect(diagnoseResponse(403, { message: "This takes the Operator role." }, API, "application/json")).toMatchObject({ kind: "authorization", summary: "This takes the Operator role." });
  });

  it("a server error is the server's, and an old bridge is a compatibility problem", () => {
    expect(diagnoseResponse(502, null, API, "text/html").kind).toBe("server");
    expect(diagnoseResponse(426, { message: "too old" }, API, "application/json").kind).toBe("compatibility");
  });
});
