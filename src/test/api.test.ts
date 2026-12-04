import { test } from "node:test";
import assert from "node:assert/strict";
import { NoctHostClient, ApiError, contextValueFor, priceLabel, sshCommand, sshTarget, resolveApiUrl, errorMessage, DEFAULT_API_URL, Server } from "../api";

const base: Server = {
  id: "s1",
  label: "bot",
  status: "ACTIVE",
  provider: "hetzner",
  region: "fsn",
  plan: "vc2-1c-1gb",
  ipv4: "203.0.113.10",
  hourlyPrice: "0.013699",
  accessType: "ssh",
};

function fakeFetch(status: number, body: unknown, seen: { url?: string; init?: RequestInit } = {}) {
  return (async (url: string, init?: RequestInit) => {
    seen.url = url;
    seen.init = init;
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

test("listServers sends the bearer key and drops destroyed servers", async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const c = new NoctHostClient("https://api.example/", "nh_test", fakeFetch(200, { servers: [base, { ...base, id: "s2", status: "DESTROYED" }] }, seen));
  const list = await c.listServers();
  assert.equal(list.length, 1);
  assert.equal(seen.url, "https://api.example/servers");
  assert.equal((seen.init!.headers as Record<string, string>).Authorization, "Bearer nh_test");
});

test("401 becomes a readable ApiError", async () => {
  const c = new NoctHostClient("https://api.example", "bad", fakeFetch(401, { error: "Unauthorized" }));
  await assert.rejects(c.billing(), (e: unknown) => e instanceof ApiError && e.status === 401 && /API key/.test(e.message));
});

test("destroy uses DELETE on the server id", async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const c = new NoctHostClient("https://api.example", "k", fakeFetch(202, { ok: true }, seen));
  await c.destroy("a/b");
  assert.equal(seen.init!.method, "DELETE");
  assert.equal(seen.url, "https://api.example/servers/a%2Fb");
});

test("context value drives the menus", () => {
  assert.equal(contextValueFor(base), "server-active-ssh");
  assert.equal(contextValueFor({ ...base, status: "STOPPED", accessType: "rdp" }), "server-stopped-rdp");
});

test("price label: hourly and monthly", () => {
  assert.equal(priceLabel(base), "$0.014/h");
  assert.equal(priceLabel({ ...base, billingCycle: "monthly", monthlyPrice: "105" }), "$105.00/mo");
});

test("ssh command rejects anything that is not an IP", () => {
  assert.equal(sshCommand("root", "203.0.113.10"), "ssh root@203.0.113.10");
  assert.equal(sshCommand("bad user;rm", "203.0.113.10"), "ssh root@203.0.113.10");
  assert.throws(() => sshCommand("root", "1.2.3.4; rm -rf /"));
});

test("client headers carry the extension version", async () => {
  const seen: { url?: string; init?: RequestInit } = {};
  const c = new NoctHostClient("https://api.example/v1", "k", { fetchFn: fakeFetch(200, { servers: [] }, seen), version: "0.1.1" });
  await c.listServers();
  const h = seen.init!.headers as Record<string, string>;
  assert.equal(h["User-Agent"], "vscode-nocthost/0.1.1");
  assert.equal(h["X-NoctHost-Client"], "vscode/0.1.1");
  assert.ok(seen.init!.signal);
  assert.equal(seen.url, "https://api.example/v1/servers");
});

test("requests time out", async () => {
  const hang = ((_url: string, init?: RequestInit) =>
    new Promise((_r, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
  const c = new NoctHostClient("https://api.example", "k", { fetchFn: hang, timeoutMs: 20 });
  await assert.rejects(c.billing(), (e: unknown) => e instanceof ApiError && e.code === "timeout" && e.status === 0);
});

test("network failure becomes an ApiError", async () => {
  const boom = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  const c = new NoctHostClient("https://api.example", "k", boom);
  await assert.rejects(c.billing(), (e: unknown) => e instanceof ApiError && e.code === "network_error");
});

test("error shapes: code, Fastify, plain", async () => {
  const c = new NoctHostClient("https://api.example", "k", fakeFetch(409, { error: "Already being destroyed", code: "conflict" }));
  await assert.rejects(c.destroy("x"), (e: unknown) => e instanceof ApiError && e.code === "conflict" && e.message === "Already being destroyed");
  assert.equal(errorMessage(404, { statusCode: 404, error: "Not Found", message: "Route GET:/x not found" }), "Route GET:/x not found");
  assert.equal(errorMessage(400, { error: "Bad label", details: { formErrors: [], fieldErrors: {} } }), "Bad label");
  assert.equal(errorMessage(500, undefined), "Request failed (HTTP 500).");
});

test("api url: https only, workspace-proof defaults, /v1 appended to a bare host", () => {
  assert.equal(resolveApiUrl(undefined).url, DEFAULT_API_URL);
  assert.equal(resolveApiUrl("https://api.nocthost.com").url, "https://api.nocthost.com/v1");
  assert.equal(resolveApiUrl("https://api.nocthost.com/").url, "https://api.nocthost.com/v1");
  assert.equal(resolveApiUrl("https://api.nocthost.com/v1/").url, "https://api.nocthost.com/v1");
  assert.equal(resolveApiUrl("http://localhost:4000/v1").url, "http://localhost:4000/v1");
  for (const bad of ["http://evil.example", "ftp://x", "not a url", "https://user:pw@evil.example", "javascript:alert(1)"]) {
    const r = resolveApiUrl(bad);
    assert.equal(r.url, DEFAULT_API_URL, bad);
    assert.ok(r.warning, bad);
  }
});

test("ssh target: ipv4, NoctHost Cloud NAT, ipv6", () => {
  assert.deepEqual(sshTarget(base), { host: "203.0.113.10", port: 22, address: "203.0.113.10", kind: "ipv4" });
  const nat = { ...base, ipv4: null, ipv6: "2001:db8::5", nat: { ipv4: "198.51.100.7", sshPort: 20022, portStart: 20000, portCount: 50 } };
  const t = sshTarget(nat)!;
  assert.equal(t.address, "198.51.100.7:20022");
  assert.equal(sshCommand("root", t.host, t.port), "ssh -p 20022 root@198.51.100.7");
  assert.equal(sshTarget({ ...base, ipv4: null, nat: { host: "198.51.100.8", sshPort: 2222 } })!.address, "198.51.100.8:2222");
  const v6 = sshTarget({ ...base, ipv4: null, ipv6: "2001:db8::5", nat: null })!;
  assert.equal(v6.address, "2001:db8::5");
  assert.equal(sshCommand("root", v6.host, v6.port), "ssh root@2001:db8::5");
  assert.equal(sshTarget({ ...base, ipv4: null }), undefined);
  assert.throws(() => sshCommand("root", "1.2.3.4", 70000));
});
