import { readWorkspaceTedi } from "@tedix/db/queries/os-workspace-access/tedi";
import type { BaseContext } from "../rpc/orpc";
import { createError, createReasonedError, ErrorCodes } from "../rpc/orpc";
import {
	parseSkillRuntimeErrorBody,
	skillRuntimeErrorCode,
} from "./skill-runtime-error";

const SKILL_RUNTIME_TIMEOUT_MS = 30_000;
const MAX_ERROR_BODY_BYTES = 4 * 1024;

async function readErrorBody(
	response: Response,
	signal: AbortSignal,
): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return "";

	const decoder = new TextDecoder();
	let remaining = MAX_ERROR_BODY_BYTES;
	let text = "";
	const cancel = () => void reader.cancel().catch(() => {});
	signal.addEventListener("abort", cancel, { once: true });
	try {
		signal.throwIfAborted();
		while (remaining > 0) {
			const { value, done } = await reader.read();
			if (done) return text + decoder.decode();
			const prefix = value.subarray(0, remaining);
			text += decoder.decode(prefix, { stream: true });
			remaining -= prefix.byteLength;
		}
		return text;
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
}

/** Shared service-binding client for canonical skill workflow operations. */
export async function callSkillRuntime<T>(
	context: Pick<BaseContext, "db" | "env">,
	path: string,
	body: Record<string, unknown>,
): Promise<T> {
	if (
		path === "/run" &&
		typeof body.orgId === "string" &&
		typeof body.tediId === "string"
	) {
		const tedi = await readWorkspaceTedi(context.db, body.orgId, body.tediId);
		if (tedi?.status === "paused") {
			throw createReasonedError(
				ErrorCodes.CONFLICT,
				"tedi_paused",
				"This tedi is paused. Resume it in Team, then try again.",
			);
		}
	}
	const env = context.env as {
		SKILL_RUNTIME?: Fetcher;
		PLATFORM_SERVICE_TOKEN?: string;
	};
	if (!env.SKILL_RUNTIME) {
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"SKILL_RUNTIME service binding not configured",
		);
	}
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"X-Service-Binding": "true",
	};
	if (env.PLATFORM_SERVICE_TOKEN) {
		headers.Authorization = `Bearer ${env.PLATFORM_SERVICE_TOKEN}`;
	}
	const signal = AbortSignal.timeout(SKILL_RUNTIME_TIMEOUT_MS);
	// Bound the caller even when the binding does not honor the fetch signal.
	const { promise: deadline, reject } = Promise.withResolvers<never>();
	const onTimeout = () =>
		reject(
			createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				`skill-runtime ${path} timed out`,
			),
		);
	signal.addEventListener("abort", onTimeout, { once: true });

	try {
		const response = await Promise.race([
			deadline,
			env.SKILL_RUNTIME.fetch(`https://skill-runtime${path}`, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				signal,
			}),
		]);
		if (!response.ok) {
			const text = await Promise.race([
				deadline,
				readErrorBody(response, signal).catch(() => ""),
			]);
			const runtimeError = parseSkillRuntimeErrorBody(text);
			const runtimeLabel = runtimeError.code
				? `${runtimeError.code}: `
				: `skill-runtime ${path} failed (${response.status}): `;
			throw createError(
				skillRuntimeErrorCode(response.status),
				`${runtimeLabel}${runtimeError.message ?? (text || response.statusText)}`,
				{
					service: "skill-runtime",
					path,
					status: response.status,
					runtimeCode: runtimeError.code,
				},
			);
		}
		return await Promise.race([deadline, response.json<T>()]);
	} finally {
		signal.removeEventListener("abort", onTimeout);
	}
}
