import type { WorkstationBootstrapReadiness } from "@tedix/api-contract/schemas/workstation-bootstrap";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { outboundTraceMeta } from "@tedix/mcp-shared/trace-context";
import {
	hostSetting,
	type PlatformDomainEnv,
	platformDomain,
} from "@tedix/worker-kit/platform-hosts";
import type {
	WorkstationExecInput,
	WorkstationIdentity,
	WorkstationProcessCancelInput,
	WorkstationProcessStartInput,
	WorkstationProcessStatusInput,
	WorkstationProcessWaitInput,
	WorkstationReleaseInput,
	WorkstationStatusInput,
	WorkstationToolInput,
} from "./workstation-inputs";

const WORKSTATION_HEADER = "X-Tedix-Workstation";
const WORKSTATION_CONVERSATION_HEADER = "X-Tedix-Workstation-Conversation-Id";
const WORKSTATION_RUN_HEADER = "X-Tedix-Workstation-Run-Id";
const DEFAULT_WAKE_TIMEOUT_MS = 240_000;
const DEFAULT_EXEC_REQUEST_TIMEOUT_MS = 120_000;

export type WorkstationEnv = PlatformDomainEnv & {
	TEDI_HOST_SUFFIX?: string;
	TEDI_SERVICE?: Fetcher;
};

/** `{slug}.<TEDI_HOST_SUFFIX>`, defaulting to `{slug}.tedi.<platform domain>`. */
export function tediHostForSlug(
	slug: string,
	env: PlatformDomainEnv & { TEDI_HOST_SUFFIX?: string },
): string {
	return `${slug}.${hostSetting(env.TEDI_HOST_SUFFIX, `tedi.${platformDomain(env)}`)}`;
}

function isAbortError(error: unknown): boolean {
	return (
		(error instanceof DOMException && error.name === "AbortError") ||
		(error instanceof Error && error.name === "AbortError")
	);
}

function wakeTimeoutPayload(error: string): Record<string, unknown> {
	const bootstrap: WorkstationBootstrapReadiness = {
		toolsReady: false,
		secretsReady: false,
		repoReady: false,
		depsReady: false,
		environmentReady: false,
		installStatus: "blocked",
		installProcessId: "bootstrap-install",
		lockfileHash: null,
		packageManager: null,
		lastInstallExitCode: null,
		lastInstallArtifactRef: null,
		lastBootstrapError: error,
		nextAction: "open_computer",
		nextCommand: null,
		dimensions: {
			toolsReady: false,
			secretsReady: false,
			repoReady: false,
			depsReady: false,
		},
	};
	return {
		ok: false,
		ready: false,
		error,
		setupError: error,
		bootstrap,
		readiness: bootstrap.dimensions,
	};
}

/** Classify the existing edge denial templates without retaining identifiers,
 * response bodies, or arbitrary upstream error text in the Code Mode result. */
function workstationFilesDenial(payload: unknown): string {
	if (!payload || typeof payload !== "object" || Array.isArray(payload))
		return "forbidden_unknown";
	const error = (payload as Record<string, unknown>).error;
	if (
		typeof error !== "string" ||
		error.length > 512 ||
		/[\u0000-\u001f\u007f]/.test(error)
	)
		return "forbidden_unknown";
	const templates: Array<[RegExp, string]> = [
		[
			/^workstation lease \S{1,128} is not in this organization$/,
			"org_mismatch",
		],
		[
			/^workstationId \S{1,128} does not match lease \S{1,128}$/,
			"workstation_mismatch",
		],
		[
			/^workstation lease \S{1,128} has no participant for tedi \S{1,128}$/,
			"participant_missing",
		],
		[
			/^workstation lease \S{1,128} has no selectable participant$/,
			"participant_missing",
		],
		[
			/^workstation participant \S{1,128} is not active$/,
			"participant_inactive",
		],
		[
			/^workstation participant \S{1,128} does not belong to lease \S{1,128}$/,
			"participant_lease_mismatch",
		],
		[
			/^workstation participant \S{1,128} does not belong to tedi \S{1,128}$/,
			"participant_tedi_mismatch",
		],
		[
			/^workstation session \S{1,128} belongs to participant \S{1,128}$/,
			"session_owner_mismatch",
		],
	];
	return (
		templates.find(([pattern]) => pattern.test(error))?.[1] ??
		"forbidden_unknown"
	);
}

async function callWorkstation(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	path:
		| "dev-server"
		| "exec"
		| "files"
		| "join"
		| "process/cancel"
		| "process/start"
		| "process/status"
		| "process/wait"
		| "provision"
		| "release"
		| "status"
		| "wake",
	input: Record<string, unknown> = {},
	options: {
		conversationProvenance?: { conversationId: string; runId: string } | null;
		timeoutMs?: number;
		signal?: AbortSignal;
	} = {},
): Promise<unknown> {
	if (!env.TEDI_SERVICE) {
		return {
			ok: false,
			error: "TEDI_SERVICE binding is not configured",
		};
	}

	const timeoutMs = options.timeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS;
	const timeoutController = new AbortController();
	const timeout = setTimeout(() => timeoutController.abort(), timeoutMs);
	// Compose the caller's cancellation signal (e.g. an MCP `extra.signal`)
	// with the internal timeout so an aborted caller stops the outbound fetch
	// immediately instead of leaving the sandbox call running unattended.
	const signal = options.signal
		? AbortSignal.any([timeoutController.signal, options.signal])
		: timeoutController.signal;
	const traceId =
		typeof input.traceId === "string" && input.traceId.trim()
			? input.traceId.trim()
			: undefined;
	try {
		const response = await env.TEDI_SERVICE.fetch(
			new Request(`https://tedi/api/admin/workstation/${path}`, {
				body: JSON.stringify({
					...input,
				}),
				headers: {
					"Content-Type": "application/json",
					"X-Service-Binding": "true",
					"X-Tedix-Host": tediHostForSlug(identity.slug, env),
					"X-Tedix-Org-Id": identity.orgId ?? "",
					"X-Tedix-Tedi-Id": identity.tediId,
					...outboundTraceMeta(traceId),
					[WORKSTATION_HEADER]: "true",
					...(path === "process/start" && options.conversationProvenance
						? {
								[WORKSTATION_CONVERSATION_HEADER]:
									options.conversationProvenance.conversationId,
								[WORKSTATION_RUN_HEADER]: options.conversationProvenance.runId,
							}
						: {}),
				},
				method: "POST",
				signal,
			}),
		);
		const text = await response.text();
		let payload: unknown = text;
		try {
			payload = text ? JSON.parse(text) : null;
		} catch {
			// Keep the raw body; upstream errors are often plain text.
		}
		if (!response.ok) {
			if (path === "files" && response.status === 403) {
				return {
					ok: false,
					status: response.status,
					error: `workstation_files_denied:${workstationFilesDenial(payload)} (HTTP 403)`,
				};
			}
			if (path === "files" && [400, 502].includes(response.status)) {
				const failure = asRecord(payload);
				if (failure?.ok === false && typeof failure.error === "string")
					return { ...failure, status: response.status, body: payload };
			}
			return {
				ok: false,
				status: response.status,
				error: response.statusText || "workstation request failed",
				body: payload,
			};
		}
		return payload;
	} catch (err) {
		const aborted = isAbortError(err);
		const cancelled = aborted && options.signal?.aborted === true;
		const error = cancelled
			? `workstation ${path} cancelled by caller`
			: aborted
				? `workstation ${path} timed out after ${timeoutMs}ms`
				: err instanceof Error
					? err.message
					: String(err);
		if ((path === "wake" || path === "provision") && aborted && !cancelled)
			return wakeTimeoutPayload(error);
		// A request timeout stops THIS caller waiting; it never reaches the
		// workstation, so a dispatched process keeps running there. Report it
		// structurally so process callers can hand back a polling receipt
		// instead of a failure the model reads as a killed command.
		return {
			ok: false,
			error,
			...(aborted && !cancelled
				? { requestTimedOut: true, waitedMs: timeoutMs }
				: {}),
		};
	} finally {
		clearTimeout(timeout);
	}
}

export async function requestWorkstationAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationToolInput = {},
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(
		env,
		identity,
		"provision",
		{
			attemptId: input.attemptId,
			executionId: input.executionId,
			preparation: input.preparation,
			kernelRunId: input.kernelRunId,
			reason: input.reason || "isolate-requested workstation",
			setupPlan: input.setupPlan,
			workItemId: input.workItemId,
		},
		options,
	);
}

export async function readWorkstationStatusAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationStatusInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "status", input, {
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function reconcileWorkstation(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationStatusInput,
): Promise<unknown> {
	return callWorkstation(env, identity, "wake", input, {
		timeoutMs: DEFAULT_WAKE_TIMEOUT_MS,
	});
}

export async function execWorkstationAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationExecInput,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "exec", input, {
		timeoutMs:
			options.timeoutMs ??
			Math.max(input.timeoutMs ?? 0, DEFAULT_EXEC_REQUEST_TIMEOUT_MS),
		signal: options.signal,
	});
}

export async function releaseWorkstationAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationReleaseInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "release", input, {
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function startWorkstationProcessAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessStartInput,
	options: {
		conversationProvenance?: { conversationId: string; runId: string } | null;
		timeoutMs?: number;
	} = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "process/start", input, {
		conversationProvenance: options.conversationProvenance,
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function startWorkstationDevServer(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: Record<string, unknown>,
): Promise<unknown> {
	return callWorkstation(env, identity, "dev-server", input, {
		timeoutMs: 45_000,
	});
}

export async function readWorkstationProcessAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessStatusInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "process/status", input, {
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function waitWorkstationProcessAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessWaitInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "process/wait", input, {
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function cancelWorkstationProcessAdapter(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: WorkstationProcessCancelInput,
	options: { timeoutMs?: number } = {},
): Promise<unknown> {
	return callWorkstation(env, identity, "process/cancel", input, {
		timeoutMs: options.timeoutMs ?? DEFAULT_EXEC_REQUEST_TIMEOUT_MS,
	});
}

export async function operateComputerFiles(
	env: WorkstationEnv,
	identity: WorkstationIdentity,
	input: Record<string, unknown>,
): Promise<unknown> {
	return callWorkstation(env, identity, "files", input);
}
