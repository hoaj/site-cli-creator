// A small client for remote mode (`mcp --http`) used by the generator's e2e test: the Owner's
// Server sign-in (OAuth 2.1 with PKCE), tool calls through /mcp and the Setup page's upload. It
// is the generator's own test code and never ships to a plugin (not under starter/). The sign-in
// and the /mcp request are the Starter's own test helpers; only what the e2e needs on top lives here.

import { mcpRequest, signInOwner } from "../starter/skill/cli/tests/helpers";

/** The whole Server sign-in. Returns the access token. */
export const signIn = async (base: string, password: string) => (await signInOwner(base, password)).tokens.access_token as string;

/** One JSON-RPC call to /mcp; the body is returned as text too, for the leak check. */
export async function mcpCall(base: string, accessToken: string, method: string, params?: unknown): Promise<{ status: number; text: string; json: any }> {
  const res = await fetch(`${base}/mcp`, mcpRequest(accessToken, method, params));
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json };
}

/** Uploads a Session as text on the Setup page. */
export async function upload(base: string, password: string, text: string): Promise<{ status: number; text: string }> {
  const form = new FormData();
  form.set("password", password);
  form.set("session_text", text);
  const res = await fetch(`${base}/setup/session`, { method: "POST", body: form });
  return { status: res.status, text: await res.text() };
}

/** A Setup page action that takes only the password: "delete" or "signout". */
export async function setupAction(base: string, path: "delete" | "signout", password: string): Promise<{ status: number; text: string }> {
  const res = await fetch(`${base}/setup/${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ password }) });
  return { status: res.status, text: await res.text() };
}
