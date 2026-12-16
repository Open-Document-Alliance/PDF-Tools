import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";

import {
  authenticate, authorizationServerMetadata, authorize, authorizeDecision, CONSENT_PAGE_CSP, NAVIGATION_PAGE_CSP,
  isAllowedRedirectUri, luminCallback, protectedResourceMetadata, register, signingConfig, token,
} from "../remote/sign-oauth.mjs";

const ORIGIN = "https://mcp.opendocuments.ai";
const NOW = 1_800_000_000;
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const ENV = {
  PDF_TOOLS_SIGN_ENABLED: "1",
  PDF_TOOLS_SIGN_SEALING_KEYS: `k1:${"c".repeat(64)}`,
  PDF_TOOLS_LUMIN_CLIENT_ID: "synthetic-lumin-client",
  PDF_TOOLS_LUMIN_CLIENT_SECRET: "synthetic-lumin-secret",
};
const config = signingConfig(ENV);
const b64url = buffer => Buffer.from(buffer).toString("base64url");
const challengeOf = verifier => b64url(createHash("sha256").update(verifier).digest());

/** A fake Lumin token endpoint that records what it was sent. */
function fakeLumin({ accessToken = "synthetic-lumin-access", refreshToken = "synthetic-lumin-refresh", expiresIn = 3600, status = 200, scope = "openid profile.read sign:requests offline_access" } = {}) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init, form: new URLSearchParams(init.body) });
    const body = { access_token: accessToken, token_type: "bearer", expires_in: expiresIn };
    if (refreshToken !== null) body.refresh_token = refreshToken;
    if (scope !== null) body.scope = scope;
    return new Response(JSON.stringify(body), {
      status, headers: { "content-type": "application/json" },
    });
  };
  return { fetchFn, calls };
}

async function registerClient(redirectUris = [CALLBACK], clientName = "Claude") {
  const response = await register(new Request(`${ORIGIN}/oauth/register`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: redirectUris, client_name: clientName }),
  }), config, NOW);
  return { status: response.status, body: await response.json() };
}

function authorizeUrl(clientId, overrides = {}) {
  const verifier = overrides.verifier ?? b64url(randomBytes(32));
  const url = new URL(`${ORIGIN}/oauth/authorize`);
  const params = { response_type: "code", client_id: clientId, redirect_uri: CALLBACK, code_challenge: challengeOf(verifier), code_challenge_method: "S256", state: "claude-state-1", scope: "sign", resource: `${ORIGIN}/mcp/sign`, ...overrides.params };
  for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
  return { url: url.href, verifier };
}

/** Read the consent page: the sealed pending value and the cookie set with it. */
async function consent(page) {
  const html = await page.text();
  const pending = /name="pending" value="([^"]+)"/.exec(html)[1];
  const cookie = page.headers.get("set-cookie").split(";")[0];
  return { html, pending, cookie };
}

function decide({ pending, cookie, decision = "allow" }) {
  return authorizeDecision(new Request(`${ORIGIN}/oauth/authorize`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
    body: new URLSearchParams({ pending, decision }).toString(),
  }), config, NOW + 2);
}

/** The URL the consent answer navigates to (meta refresh, matching link). */
async function luminTargetOf(response) {
  const html = await response.clone().text();
  const refresh = /<meta http-equiv="refresh" content="0;url=([^"]+)">/.exec(html);
  const link = /<a href="([^"]+)" rel="noreferrer">/.exec(html);
  const decode = value => value.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  expect(refresh && link && refresh[1] === link[1]).toBe(true);
  return new URL(decode(refresh[1]));
}

async function fullFlow(lumin = fakeLumin()) {
  const { body: client } = await registerClient();
  const { url, verifier } = authorizeUrl(client.client_id);
  const page = authorize(new Request(url), config, NOW);
  const toLumin = await decide(await consent(page));
  const luminUrl = await luminTargetOf(toLumin);
  const callback = await luminCallback(new Request(`${ORIGIN}/oauth/lumin/callback?code=synthetic-lumin-code&state=${encodeURIComponent(luminUrl.searchParams.get("state"))}`), config, NOW + 5, { fetchFn: lumin.fetchFn });
  const back = new URL(callback.headers.get("location"));
  const tokenResponse = await token(new Request(`${ORIGIN}/oauth/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), code_verifier: verifier, redirect_uri: CALLBACK, client_id: client.client_id }).toString(),
  }), config, NOW + 10, { fetchFn: lumin.fetchFn });
  return { client, verifier, toLumin, luminUrl, callback, back, tokenResponse, lumin };
}

describe("hosted signing OAuth (stateless proxy to Lumin)", () => {
  it("is unavailable unless explicitly enabled and fully configured", async () => {
    expect(signingConfig({ ...ENV, PDF_TOOLS_SIGN_ENABLED: undefined })).toBeNull();
    expect(signingConfig({ ...ENV, PDF_TOOLS_SIGN_SEALING_KEYS: "bad" })).toBeNull();
    expect(signingConfig({ ...ENV, PDF_TOOLS_LUMIN_CLIENT_ID: "" })).toBeNull();
    expect(signingConfig({ ...ENV, PDF_TOOLS_LUMIN_CLIENT_SECRET: "" })).toBeNull();
    expect(signingConfig({ ...ENV, PDF_TOOLS_LUMIN_CLIENT_SECRET: undefined })).toBeNull();
    const response = await register(new Request(`${ORIGIN}/oauth/register`, { method: "POST", body: "{}" }), null, NOW);
    expect(response.status).toBe(503);
  });

  it("publishes resource and authorization-server metadata for the signing path", async () => {
    const resource = await protectedResourceMetadata(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp/sign`)).json();
    expect(resource).toMatchObject({ resource: `${ORIGIN}/mcp/sign`, authorization_servers: [ORIGIN], scopes_supported: ["sign"] });
    const server = await authorizationServerMetadata(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`)).json();
    expect(server).toMatchObject({ issuer: ORIGIN, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
  });

  it("only registers Claude callbacks and loopback redirect URIs", async () => {
    expect(isAllowedRedirectUri(CALLBACK)).toBe(true);
    expect(isAllowedRedirectUri("https://claude.com/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirectUri("http://127.0.0.1:33418/callback")).toBe(true);
    expect(isAllowedRedirectUri("http://localhost:8080/cb")).toBe(true);
    for (const bad of ["https://evil.example/cb", "https://claude.ai.evil.example/api/mcp/auth_callback", "http://claude.ai/api/mcp/auth_callback", "http://10.0.0.1/cb", "http://user@127.0.0.1/cb", "javascript:alert(1)"]) {
      expect(isAllowedRedirectUri(bad), bad).toBe(false);
    }
    expect((await registerClient(["https://evil.example/cb"])).status).toBe(400);
    expect((await registerClient([CALLBACK, "https://evil.example/cb"])).status).toBe(400);
  });

  it("completes register, authorize, Lumin callback and code exchange without storing anything", async () => {
    const { toLumin, luminUrl, back, tokenResponse, lumin } = await fullFlow();
    expect(toLumin.status).toBe(200);
    expect(toLumin.headers.get("location")).toBeNull();
    expect(luminUrl.origin + luminUrl.pathname).toBe("https://auth.luminpdf.com/oauth2/auth");
    expect(luminUrl.searchParams.get("client_id")).toBe("synthetic-lumin-client");
    expect(luminUrl.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/oauth/lumin/callback`);
    expect(luminUrl.searchParams.get("scope")).toBe("openid profile.read sign:requests offline_access");
    expect(luminUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("state")).toBe("claude-state-1");
    expect(back.searchParams.get("iss")).toBe(ORIGIN);
    expect(back.searchParams.get("code")).not.toContain("synthetic-lumin-access");

    const [exchange] = lumin.calls;
    expect(exchange.init.headers["user-agent"]).toMatch(/^PDF-Tools\/\d+\.\d+\.\d+/);
    expect(exchange.form.get("grant_type")).toBe("authorization_code");
    // client_secret_post: the secret travels in the form body, never in a header.
    expect(exchange.form.get("client_id")).toBe("synthetic-lumin-client");
    expect(exchange.form.get("client_secret")).toBe("synthetic-lumin-secret");
    expect(exchange.init.headers.authorization).toBeUndefined();
    expect(challengeOf(exchange.form.get("code_verifier"))).toBe(luminUrl.searchParams.get("code_challenge"));

    expect(tokenResponse.status).toBe(200);
    const tokens = await tokenResponse.json();
    expect(tokens).toMatchObject({ token_type: "Bearer", scope: "sign" });
    expect(tokens.expires_in).toBeLessThanOrEqual(3600);
    expect(JSON.stringify(tokens)).not.toContain("synthetic-lumin");
    const authorized = authenticate(new Request(`${ORIGIN}/mcp/sign`, { headers: { authorization: `Bearer ${tokens.access_token}` } }), config, NOW + 20);
    expect(authorized.luminAccessToken).toBe("synthetic-lumin-access");
  });

  it("refuses a code exchange with the wrong verifier, client or redirect", async () => {
    const { client, back } = await fullFlow();
    const { body: other } = await registerClient();
    const attempt = fields => token(new Request(`${ORIGIN}/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), redirect_uri: CALLBACK, client_id: client.client_id, code_verifier: b64url(randomBytes(32)), ...fields }).toString(),
    }), config, NOW + 10);
    expect((await attempt({})).status).toBe(400);
    expect((await attempt({ client_id: other.client_id })).status).toBe(400);
    expect((await attempt({ redirect_uri: "http://127.0.0.1:1/cb" })).status).toBe(400);
    expect((await attempt({ client_id: "not-a-client" })).status).toBe(401);
  });

  it("expires codes after a minute and refuses a code presented as an access token", async () => {
    const { client, verifier, back } = await fullFlow();
    const late = await token(new Request(`${ORIGIN}/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: back.searchParams.get("code"), code_verifier: verifier, redirect_uri: CALLBACK, client_id: client.client_id }).toString(),
    }), config, NOW + 5 + 61);
    expect(late.status).toBe(400);
    const misuse = authenticate(new Request(`${ORIGIN}/mcp/sign`, { headers: { authorization: `Bearer ${back.searchParams.get("code")}` } }), config, NOW + 10);
    expect(misuse.response.status).toBe(401);
    expect(misuse.response.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp/sign"`);
  });

  it("never redirects to an unregistered URI, even with a valid client", async () => {
    const { body: client } = await registerClient();
    const { url } = authorizeUrl(client.client_id, { params: { redirect_uri: "http://127.0.0.1:9999/cb" } });
    const response = authorize(new Request(url), config, NOW);
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
  });

  it("returns authorize errors to the registered client and requires S256 PKCE", async () => {
    const { body: client } = await registerClient();
    const plain = authorize(new Request(authorizeUrl(client.client_id, { params: { code_challenge_method: "plain" } }).url), config, NOW);
    expect(new URL(plain.headers.get("location")).searchParams.get("error")).toBe("invalid_request");
    const scope = authorize(new Request(authorizeUrl(client.client_id, { params: { scope: "admin" } }).url), config, NOW);
    expect(new URL(scope.headers.get("location")).searchParams.get("error")).toBe("invalid_scope");
    const target = authorize(new Request(authorizeUrl(client.client_id, { params: { resource: "https://other.example/mcp" } }).url), config, NOW);
    expect(new URL(target.headers.get("location")).searchParams.get("error")).toBe("invalid_target");
  });

  it("shows its own consent page before Lumin, bound to the browser that saw it", async () => {
    const { body: client } = await registerClient([CALLBACK], "<script>alert(1)</script> Claude");
    const page = authorize(new Request(authorizeUrl(client.client_id).url), config, NOW);
    expect(page.status).toBe(200);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toBe(CONSENT_PAGE_CSP);
    expect(page.headers.get("set-cookie")).toMatch(/^__Host-pdftools_consent=[A-Za-z0-9_-]+; Path=\/; Secure; HttpOnly; SameSite=Strict/);
    const seen = await consent(page);
    expect(seen.html).not.toContain("<script>");
    expect(seen.html).toContain("&lt;script&gt;");
    expect(seen.html).toContain("claude.ai");

    const withoutCookie = await decide({ pending: seen.pending, cookie: null });
    expect(withoutCookie.status).toBe(403);
    expect(withoutCookie.headers.get("location")).toBeNull();
    const otherBrowser = await decide({ pending: seen.pending, cookie: "__Host-pdftools_consent=someone-elses-nonce" });
    expect(otherBrowser.status).toBe(403);
    const cancelled = await decide({ ...seen, decision: "deny" });
    expect(cancelled.status).toBe(200);
    expect(cancelled.headers.get("location")).toBeNull();
    const back = await luminTargetOf(cancelled);
    expect(back.origin + back.pathname).toBe(CALLBACK);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("claude-state-1");
    expect(back.searchParams.get("iss")).toBe(ORIGIN);
    expect(back.searchParams.get("error_description")).toBe("The person cancelled.");
    expect(cancelled.headers.get("content-security-policy")).toBe(NAVIGATION_PAGE_CSP);
    expect(cancelled.headers.get("set-cookie")).toMatch(/^__Host-pdftools_consent=; .*Max-Age=0/);
    const late = await authorizeDecision(new Request(`${ORIGIN}/oauth/authorize`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie: seen.cookie },
      body: new URLSearchParams({ pending: seen.pending, decision: "allow" }).toString(),
    }), config, NOW + 601);
    expect(late.status).toBe(400);
  });

  it("hands the browser on to Lumin with a page of its own, so form-action never meets Lumin's redirects", async () => {
    // Chrome applies the consent page's form-action to every redirect after the
    // POST. Lumin's authorize endpoint redirects to account.luminpdf.com, so a
    // 303 from the POST was blocked in the browser (2026-12-16).
    const { toLumin, luminUrl } = await fullFlow();
    expect(toLumin.status).toBe(200);
    expect(toLumin.headers.get("location")).toBeNull();
    expect(toLumin.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(toLumin.headers.get("content-security-policy")).toBe(NAVIGATION_PAGE_CSP);
    expect(NAVIGATION_PAGE_CSP).toContain("form-action 'none'");
    expect(toLumin.headers.get("referrer-policy")).toBe("no-referrer");
    expect(toLumin.headers.get("x-frame-options")).toBe("DENY");
    expect(toLumin.headers.get("set-cookie")).toMatch(/^__Host-pdftools_consent=; .*Max-Age=0/);
    expect(luminUrl.origin + luminUrl.pathname).toBe("https://auth.luminpdf.com/oauth2/auth");
    const html = await toLumin.text();
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).not.toMatch(/<script|<form/i);
    expect(html).not.toContain("synthetic-lumin-secret");
    // The consent form only ever posts to itself, and its answer never redirects.
    expect(CONSENT_PAGE_CSP).toBe("default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  });

  it("explains a second Continue after the first one already went through", async () => {
    const { body: client } = await registerClient();
    const seen = await consent(authorize(new Request(authorizeUrl(client.client_id).url), config, NOW));
    const first = await decide(seen);
    expect(first.status).toBe(200);
    // The browser dropped the cookie the first answer cleared.
    const second = await decide({ pending: seen.pending, cookie: null });
    expect(second.status).toBe(403);
    expect(await second.text()).toContain("already continued");
  });

  it("keeps a hostile state and an odd loopback callback inert on the navigation page", async () => {
    for (const redirect of ["http://127.0.0.1:9/a'b%22c%3Cd%3E", "http://[::1]:9/cb", "http://localhost:9/cb;url=https://evil.example"]) {
      const { body: client } = await registerClient([redirect]);
      const { url } = authorizeUrl(client.client_id, { params: { redirect_uri: redirect, state: `"><script>x</script>'` } });
      const seen = await consent(authorize(new Request(url), config, NOW));
      const cancelled = await decide({ ...seen, decision: "deny" });
      expect(await cancelled.clone().text()).not.toMatch(/<script/i);
      const target = await luminTargetOf(cancelled);
      expect(`${target.origin}${target.pathname}`).toBe(new URL(redirect).origin + new URL(redirect).pathname);
      expect(target.searchParams.get("state")).toBe(`"><script>x</script>'`);
      expect(target.searchParams.get("error")).toBe("access_denied");
    }
  });

  it("refuses a tampered or expired Lumin callback state without redirecting", async () => {
    const { luminUrl } = await fullFlow();
    const state = luminUrl.searchParams.get("state");
    const tampered = await luminCallback(new Request(`${ORIGIN}/oauth/lumin/callback?code=x&state=${encodeURIComponent(state.slice(0, -2) + "AA")}`), config, NOW);
    expect(tampered.status).toBe(400);
    expect(tampered.headers.get("location")).toBeNull();
    // The Lumin state is sealed at the consent decision (NOW + 2) for 10 minutes.
    const expired = await luminCallback(new Request(`${ORIGIN}/oauth/lumin/callback?code=x&state=${encodeURIComponent(state)}`), config, NOW + 2 + 600);
    expect(expired.status).toBe(400);
  });

  it("reports a declined Lumin authorization and a failed exchange back to Claude", async () => {
    const { luminUrl } = await fullFlow();
    const state = encodeURIComponent(luminUrl.searchParams.get("state"));
    const declined = await luminCallback(new Request(`${ORIGIN}/oauth/lumin/callback?error=access_denied&state=${state}`), config, NOW);
    expect(new URL(declined.headers.get("location")).searchParams.get("error")).toBe("access_denied");
    const failed = await luminCallback(new Request(`${ORIGIN}/oauth/lumin/callback?code=x&state=${state}`), config, NOW, { fetchFn: fakeLumin({ status: 400 }).fetchFn });
    expect(new URL(failed.headers.get("location")).searchParams.get("error")).toBe("server_error");
  });

  it("refreshes through Lumin and keeps the refresh token bound to its client", async () => {
    const { client, tokenResponse } = await fullFlow();
    const { refresh_token: refreshToken } = await tokenResponse.json();
    const lumin = fakeLumin({ accessToken: "synthetic-lumin-access-2", refreshToken: "synthetic-lumin-refresh-2" });
    const refreshed = await token(new Request(`${ORIGIN}/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.client_id }).toString(),
    }), config, NOW + 4000, { fetchFn: lumin.fetchFn });
    expect(refreshed.status).toBe(200);
    expect(lumin.calls[0].form.get("refresh_token")).toBe("synthetic-lumin-refresh");
    const next = await refreshed.json();
    expect(authenticate(new Request(`${ORIGIN}/mcp/sign`, { headers: { authorization: `Bearer ${next.access_token}` } }), config, NOW + 4001).luminAccessToken).toBe("synthetic-lumin-access-2");
    // Lumin rotated the refresh token: the next refresh must send the new one, never the spent one.
    const rotated = fakeLumin({ accessToken: "synthetic-lumin-access-3", refreshToken: "synthetic-lumin-refresh-3" });
    const third = await token(new Request(`${ORIGIN}/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: next.refresh_token, client_id: client.client_id }).toString(),
    }), config, NOW + 8000, { fetchFn: rotated.fetchFn });
    expect(third.status).toBe(200);
    expect(rotated.calls[0].form.get("refresh_token")).toBe("synthetic-lumin-refresh-2");
    const { body: other } = await registerClient();
    const stolen = await token(new Request(`${ORIGIN}/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: other.client_id }).toString(),
    }), config, NOW + 4000, { fetchFn: lumin.fetchFn });
    expect(stolen.status).toBe(400);
  });

  it("accepts a Lumin grant with or without offline_access, and refuses any other scope change", async () => {
    for (const scope of ["openid profile.read sign:requests offline_access", "openid profile.read sign:requests", "offline_access sign:requests openid profile.read", null]) {
      const { tokenResponse } = await fullFlow(fakeLumin({ scope }));
      expect(tokenResponse.status).toBe(200);
    }
    for (const scope of ["openid profile.read", "openid profile.read sign:requests sign:admin", "openid profile.read sign:requests offline_access offline_access"]) {
      const { callback } = await fullFlow(fakeLumin({ scope }));
      expect(new URL(callback.headers.get("location")).searchParams.get("error")).toBe("server_error");
    }
  });

  it("without a Lumin refresh token, issues no refresh token and the access token still works", async () => {
    const { tokenResponse } = await fullFlow(fakeLumin({ refreshToken: null, scope: "openid profile.read sign:requests" }));
    expect(tokenResponse.status).toBe(200);
    const tokens = await tokenResponse.json();
    expect(tokens.refresh_token).toBeUndefined();
    expect(tokens.expires_in).toBeLessThanOrEqual(3600);
    expect(authenticate(new Request(`${ORIGIN}/mcp/sign`, { headers: { authorization: `Bearer ${tokens.access_token}` } }), config, NOW + 20).luminAccessToken).toBe("synthetic-lumin-access");
  });

  it("keeps the Lumin refresh token when a refresh returns none, and reconnects when Lumin refuses", async () => {
    const { client, tokenResponse } = await fullFlow();
    const { refresh_token: first } = await tokenResponse.json();
    const refreshWith = (refreshToken, lumin, at) => token(new Request(`${ORIGIN}/oauth/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.client_id }).toString(),
    }), config, at, { fetchFn: lumin.fetchFn });
    const noRotation = fakeLumin({ accessToken: "synthetic-lumin-access-2", refreshToken: null });
    const second = await refreshWith(first, noRotation, NOW + 4000);
    expect(second.status).toBe(200);
    expect(noRotation.calls[0].form.get("refresh_token")).toBe("synthetic-lumin-refresh");
    expect(noRotation.calls[0].form.get("client_secret")).toBe("synthetic-lumin-secret");
    const { refresh_token: carried } = await second.json();
    expect(carried).toBeTruthy();
    const again = fakeLumin({ accessToken: "synthetic-lumin-access-3" });
    expect((await refreshWith(carried, again, NOW + 8000)).status).toBe(200);
    expect(again.calls[0].form.get("refresh_token")).toBe("synthetic-lumin-refresh");
    const refused = await refreshWith(carried, fakeLumin({ status: 400 }), NOW + 8000);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ error: "invalid_grant" });
    const narrowed = await refreshWith(carried, fakeLumin({ scope: "openid profile.read offline_access" }), NOW + 8000);
    expect(narrowed.status).toBe(400);
    expect(await narrowed.json()).toMatchObject({ error: "invalid_grant" });
  });

  it("answers a Lumin outage on refresh with 503, so the client keeps its refresh token", async () => {
    const { client, tokenResponse } = await fullFlow();
    const { refresh_token: refreshToken } = await tokenResponse.json();
    const outages = [
      async () => { throw new TypeError("fetch failed"); },
      async () => new Response("busy", { status: 502, headers: { "content-type": "text/plain" } }),
      async () => new Response("{}", { status: 503, headers: { "content-type": "application/json" } }),
      async () => new Response("{}", { status: 429, headers: { "content-type": "application/json" } }),
    ];
    for (const fetchFn of outages) {
      const response = await token(new Request(`${ORIGIN}/oauth/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.client_id }).toString(),
      }), config, NOW + 4000, { fetchFn });
      expect(response.status).toBe(503);
      expect(response.headers.get("retry-after")).toBe("30");
      const body = await response.json();
      expect(body).toMatchObject({ error: "temporarily_unavailable" });
      expect(JSON.stringify(body)).not.toMatch(/fetch failed|busy|synthetic-lumin/);
    }
    for (const status of [400, 401]) {
      const response = await token(new Request(`${ORIGIN}/oauth/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.client_id }).toString(),
      }), config, NOW + 4000, { fetchFn: fakeLumin({ status }).fetchFn });
      expect(response.status).toBe(400);
    }
  });

  it("asks for authorization with a pointer to the metadata when no token is sent", () => {
    const { response } = authenticate(new Request(`${ORIGIN}/mcp/sign`), config, NOW);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/^Bearer resource_metadata="/);
  });
});
