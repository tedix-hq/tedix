import {
	PUBLIC_PAGE_FONT_MONO,
	publicPageStyles,
} from "@tedix/design-tokens/public-page";
import {
	readSessionBrokerOrigins,
	SESSION_BROKER_NO_STORE_HEADERS,
} from "@tedix/auth/session-broker";
import { serializeCookie } from "@tedix/auth/web";
import type { BrokerEnv } from "./env";
import { AUTH_SESSION_COOKIE } from "./session-constants";

export function brokerOrigins(env: BrokerEnv) {
	return readSessionBrokerOrigins(
		env as BrokerEnv & {
			OS_URL?: string;
			SESSION_BROKER_URL?: string;
		},
	);
}

export function noStoreHeaders(init?: HeadersInit): Headers {
	const headers = new Headers(init);
	for (const [name, value] of Object.entries(SESSION_BROKER_NO_STORE_HEADERS)) {
		headers.set(name, value);
	}
	return headers;
}

const UNAVAILABLE_INTENT_CSS = publicPageStyles(`
body { min-height: 100vh; display: grid; place-items: center; padding: 24px; }
main { width: min(100%, 480px); padding: 32px; border: 1px solid var(--color-border); border-radius: 16px; background: var(--color-surface); box-shadow: 0 12px 40px rgb(0 0 0 / 8%); }
.eyebrow { margin: 0 0 12px; color: var(--color-text-secondary); font-size: 12px; font-weight: 700; letter-spacing: .12em; }
h1 { margin: 0 0 12px; font-size: 28px; line-height: 1.15; }
p { margin: 0 0 16px; color: var(--color-text-secondary); line-height: 1.55; }
a { display: inline-flex; min-height: 44px; align-items: center; justify-content: center; padding: 0 18px; border-radius: 10px; background: var(--public-action); color: #ffffff; font-weight: 650; text-decoration: none; }
code { font-family: ${PUBLIC_PAGE_FONT_MONO}; font-size: .9em; }
`);

export function unavailableIntentResponse(osOrigin: string): Response {
	return new Response(
		`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Start sign-in again · Tedix</title>
  <style>${UNAVAILABLE_INTENT_CSS}</style>
</head>
<body>
  <main>
    <p class="eyebrow">TEDIX IDENTITY</p>
    <h1>This sign-in request is no longer active</h1>
    <p>For your security, Tedix sign-in links are short-lived and work only once. No access was granted by this request.</p>
    <p>Return to Tedix OS to start a fresh sign-in. If this came from the CLI, return to your terminal and run <code>tedix login</code> again.</p>
    <a href="${osOrigin}/">Return to Tedix OS</a>
  </main>
</body>
</html>`,
		{
			status: 410,
			headers: noStoreHeaders({
				"Content-Security-Policy":
					"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
				"Content-Type": "text/html; charset=utf-8",
			}),
		},
	);
}

export function expireAuthSessionCookie(headers: Headers): void {
	headers.append(
		"Set-Cookie",
		serializeCookie(AUTH_SESSION_COOKIE, "", {
			httpOnly: true,
			maxAge: 0,
			path: "/",
			sameSite: "Lax",
			secure: true,
		}),
	);
}
