import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { ToolExecutionContext } from "./handler";

export async function sendExternalTransportRequest(
	{ url, fetchInit }: { url: string; fetchInit: RequestInit },
	ctx: ToolExecutionContext<ToolConfig>,
	isDev: boolean,
): Promise<Response> {
	if (isDev) {
		console.log(`[external-handler] ${fetchInit.method} ${url}`);
	}

	// Retry eligible gateway failures at most twice. After a 504 or 524,
	// the origin may already have processed the call, so retry only if
	// the catalog declares the tool read-only or idempotent.
	const RETRYABLE_UPSTREAM = new Set([502, 504, 520, 521, 522, 523, 524]);
	const canRetryTimeout =
		ctx.readOnlyHint === true || ctx.idempotentHint === true;
	// A run's public egress (including approval replay) gets one attempt.
	const singleFetch =
		ctx.publicEgress === true &&
		Boolean(
			ctx.callerIdentity?.skillRunId ||
			ctx.callerIdentity?.requestRunId ||
			ctx.requestMeta?.["com.tedix/approvalRequestId"],
		);
	let response = await globalThis.fetch(url, {
		...fetchInit,
		redirect: "manual",
	});
	for (
		let attempt = 0;
		attempt < 2 && !singleFetch && RETRYABLE_UPSTREAM.has(response.status);
		attempt++
	) {
		if (
			!canRetryTimeout &&
			(response.status === 504 || response.status === 524)
		)
			break;
		if (isDev) {
			console.log(
				`[external-handler] ${url} → ${response.status}, retry ${attempt + 1}/2`,
			);
		}
		await response.body?.cancel().catch(() => {});
		await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
		ctx.signal?.throwIfAborted();
		response = await globalThis.fetch(url, {
			...fetchInit,
			redirect: "manual",
		});
	}

	return response;
}
