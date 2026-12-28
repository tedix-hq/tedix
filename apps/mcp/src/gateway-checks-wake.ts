import { isServiceBinding } from "@tedix/worker-kit/request-auth";

/** Idle time after which the checker instance near this one may be gone. */
const IDLE_MS = 30_000;
let lastRequestAt: number | undefined;

/**
 * Start `apps/gateway-auth` while this instance is still resolving the app and
 * verifying the token. Both Workers often start cold for the same call, and one
 * after the other they used up the four-second deadline (27 and 28 Dec 2026).
 * The request carries no identity and its answer is ignored: the grant or
 * session check that follows is as fresh as before.
 */
export function wakeGatewayChecks(
	request: Request,
	env: Pick<CloudflareEnv, "GATEWAY_AUTH">,
	ctx: Pick<ExecutionContext, "waitUntil">,
): void {
	if (
		request.method !== "POST" ||
		isServiceBinding(request.headers) ||
		!(request.headers.has("Authorization") || request.headers.has("X-API-Key"))
	)
		return;
	const now = Date.now();
	const idle = lastRequestAt === undefined || now - lastRequestAt >= IDLE_MS;
	lastRequestAt = now;
	if (!idle) return;
	ctx.waitUntil(sendWake(env));
}

async function sendWake(
	env: Pick<CloudflareEnv, "GATEWAY_AUTH">,
): Promise<void> {
	try {
		await env.GATEWAY_AUTH.fetch("https://gateway-auth/wake", {
			method: "POST",
		});
	} catch {
		// The check that follows reports a checker that cannot answer.
	}
}
