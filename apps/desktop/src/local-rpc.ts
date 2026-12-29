import { OWNER_HOST_SESSION_HEADER } from "@tedix/api-contract/contracts/external-agent-session-schemas";
import { LOCAL_DEMO_TOKEN } from "@tedix/auth/local-demo";
import { localAddress } from "./local-ports";

export class LocalApiError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

export async function call<T>(
	path: string,
	input: object,
	session?: string,
): Promise<T> {
	const response = await fetch(`${localAddress("api")}/rpc/${path}`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${LOCAL_DEMO_TOKEN}`,
			"Content-Type": "application/json",
			...(session ? { [OWNER_HOST_SESSION_HEADER]: session } : {}),
		},
		body: JSON.stringify({ json: input }),
		redirect: "error",
		signal: AbortSignal.timeout(30_000),
	});
	const body = (await response.json().catch(() => ({}))) as {
		json?: { code?: string; message?: string };
	};
	if (!response.ok)
		throw new LocalApiError(
			body.json?.code ?? String(response.status),
			body.json?.message ?? `Local Tedix answered ${response.status}`,
		);
	return body.json as T;
}
