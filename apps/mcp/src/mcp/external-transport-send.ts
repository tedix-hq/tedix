import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type { ToolExecutionContext } from "./handler-types";

const ORIGIN_UNREACHABLE_STATUSES = [521, 522, 523];
const REPLAYABLE_UPSTREAM_STATUSES = [
	...ORIGIN_UNREACHABLE_STATUSES,
	502,
	504,
	520,
	524,
];

export async function sendExternalTransportRequest(
	{ url, fetchInit }: { url: string; fetchInit: RequestInit },
	ctx: ToolExecutionContext<ToolConfig>,
	isDev: boolean,
): Promise<Response> {
	if (isDev) {
		console.log(`[external-handler] ${fetchInit.method} ${url}`);
	}

	// If the origin may have processed the call, retry only if the catalog
	// declares the tool read-only or idempotent.
	const retryableStatuses =
		ctx.readOnlyHint === true || ctx.idempotentHint === true
			? REPLAYABLE_UPSTREAM_STATUSES
			: ORIGIN_UNREACHABLE_STATUSES;
	// A run's public egress (including approval replay) gets one attempt.
	const singleFetch =
		Boolean(ctx.expectedPolicyCredential) ||
		(ctx.publicEgress === true &&
			Boolean(
				ctx.callerIdentity?.skillRunId ||
				ctx.callerIdentity?.requestRunId ||
				ctx.requestMeta?.["com.tedix/approvalRequestId"],
			));
	let response = await globalThis.fetch(url, {
		...fetchInit,
		redirect: "manual",
	});
	for (
		let attempt = 0;
		attempt < 2 && !singleFetch && retryableStatuses.includes(response.status);
		attempt++
	) {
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
