import { askForCode } from "@/components/step-up-prompt";
import { goToSignInExpired } from "./session-expired";

/** Browser-side JSON call to the API (same origin via the Next.js rewrite). Throws with the API's message. */
export async function apiFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
  let res = await send(path, init);
  // Changes that reach every branch need a fresh code from the authenticator app (SEC6): ask, and
  // send the same request again with it. A wrong code asks again, up to three times.
  for (let tries = 0; res.status === 428 && tries < 3; tries++) {
    const asked = (await res.clone().json().catch(() => null)) as { code?: string; message?: string } | null;
    if (asked?.code !== "STEP_UP") break;
    const code = await askForCode(asked.message ?? "This reaches every branch. Enter a code from your authenticator app.");
    if (!code) throw new Error("Not changed: no code was entered.");
    res = await send(path, init, code);
  }
  if (res.status === 401) {
    goToSignInExpired();
    throw new Error("Your session ended.");
  }
  const body = res.status === 204 ? null : await res.json().catch(() => null);
  if (res.status === 403 && (body as { code?: string } | null)?.code === "2FA_REQUIRED") {
    // A plain helper, not a component: a full page load also refreshes the server-rendered layout.
    // eslint-disable-next-line @next/next/no-location-assign-relative-destination
    window.location.assign("/account");
    throw new Error("Turn on two-step sign-in first.");
  }
  if (!res.ok) {
    const message = (body as { message?: string | string[] } | null)?.message;
    throw new Error(Array.isArray(message) ? message[0] : (message ?? `Request failed (error ${res.status}).`));
  }
  return body as T;
}

function send(path: string, init: RequestInit, confirmCode?: string): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  if (confirmCode) headers.set("x-confirm-code", confirmCode);
  return fetch(path, { ...init, headers });
}
