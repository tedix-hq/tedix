import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import type { StoredAihClient } from "./external-agent-store";
import { TedixHomeClient } from "./home-client";

export type FetchLike = (
	url: string | URL | Request,
	init?: RequestInit,
) => Promise<Response>;

export type GatewayClient = Pick<TedixHomeClient, "runCode" | "close"> &
	Partial<Pick<TedixHomeClient, "runCodeWithDestructiveApproval">>;
export type GatewayClientFactory = (options: {
	headers: Record<string, string>;
	credentialProvider?: () => Promise<Record<string, string>>;
	url: string;
}) => GatewayClient;

/** Mint the short-lived exchange bearer with the principal's own AIH client. */
export async function mintAihClientToken(
	client: StoredAihClient,
	fetcher: FetchLike,
	signal: AbortSignal,
): Promise<string> {
	const response = await fetcher(client.tokenUrl, {
		signal,
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "client_credentials",
			client_id: client.clientId,
			client_secret: client.clientSecret,
			resource: client.resource,
		}).toString(),
	});
	if (
		response.status === 429 ||
		(response.status >= 500 && response.status < 600)
	) {
		throw new Error(
			`External-agent identity token endpoint is temporarily unavailable (${response.status}). Try again later.`,
		);
	}

	const payload: unknown = await response.json().catch(() => undefined);
	const failure = `External-agent identity token request failed (${response.status})`;
	if (response.status === 400 || response.status === 401) {
		const oauthError =
			isRecord(payload) && typeof payload.error === "string" && payload.error
				? `: ${payload.error}`
				: "";
		throw new Error(
			`${failure}${oauthError}. The principal's M2M client may have been revoked; an owner can run \`tedix agent start\` again to enroll this machine afresh.`,
		);
	}
	if (!response.ok) throw new Error(`${failure}.`);

	const token =
		isRecord(payload) && typeof payload.access_token === "string"
			? payload.access_token
			: "";
	if (!token)
		throw new Error(
			`${failure}. The endpoint returned no usable access token. Try again later.`,
		);
	return token;
}

export function requiredString(
	value: unknown,
	label: string,
	context: string,
): string {
	if (typeof value !== "string" || !value.trim()) {
		throw new Error(`${context} returned no ${label}`);
	}
	return value;
}

export function createGatewayClient(
	options: Parameters<GatewayClientFactory>[0],
	factory?: GatewayClientFactory,
): GatewayClient {
	return factory?.(options) ?? new TedixHomeClient(options);
}

function gatewayCode(
	namespace: string,
	tool: string,
	input: unknown,
	approvalRequestId?: string,
): string {
	// An owner approval permits one exact retry: the gateway binds it to the
	// call's arguments. A Code Mode callable takes exactly one argument, so
	// the decided request travels as an inline `_meta` key of that object; the
	// gateway strips it before fingerprinting (a second positional argument is
	// dropped, which reopened a fresh request on every start).
	const resumed =
		approvalRequestId && isRecord(input)
			? {
					...input,
					_meta: { "com.tedix/approvalRequestId": approvalRequestId },
				}
			: input;
	return `async () => await ${namespace}.${tool}(${codeModeLiteral(resumed)})`;
}

/** Error prefix for a bootstrap that waits on an owner decision; callers may defer on it. */
export const BOOTSTRAP_AWAITING_APPROVAL =
	"External-agent bootstrap is waiting for owner approval";

/** The owner approval a gateway refusal parked a call on, if that is what it was. */
export function parseOwnerApprovalRequirement(
	error: unknown,
): { approvalRequestId: string; status: string; url?: string } | null {
	const message = error instanceof Error ? error.message : String(error);
	const match =
		/Human approval required\. Request ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) \(([a-z_]+)\)(?::\s*(\S+?))?(?:\.\s|\.$|$)/i.exec(
			message,
		);
	if (!match) return null;
	return {
		approvalRequestId: match[1]!,
		status: match[2]!.toLowerCase(),
		...(match[3] ? { url: match[3] } : {}),
	};
}

/** The decided request a gateway refusal reports as already run, if that is what it was. */
export function parseUsedOwnerApproval(
	error: unknown,
): { approvalRequestId: string; status: string } | null {
	const message = error instanceof Error ? error.message : String(error);
	const match =
		/Request ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) was already used \(([a-z_]+)\)/i.exec(
			message,
		);
	if (!match) return null;
	return {
		approvalRequestId: match[1]!,
		status: match[2]!.toLowerCase(),
	};
}

export async function callGatewayTool<T>(
	client: GatewayClient,
	namespace: string,
	tool: string,
	input: unknown,
	destructiveReason?: string,
	approvalRequestId?: string,
): Promise<T> {
	const approvedInput =
		destructiveReason && isRecord(input)
			? {
					...input,
					confirmDestructive: true,
					reason: destructiveReason,
				}
			: input;
	const source = gatewayCode(namespace, tool, approvedInput, approvalRequestId);
	const normalized = normalizeCodeResult(
		destructiveReason && client.runCodeWithDestructiveApproval
			? await client.runCodeWithDestructiveApproval(source, destructiveReason)
			: await client.runCode(source),
	);
	if (normalized.truncated) {
		throw new Error(truncationErrorMessage(normalized));
	}
	if (
		isRecord(normalized.value) &&
		(normalized.value.ok === false ||
			(typeof normalized.value.status === "number" &&
				normalized.value.status >= 400))
	) {
		const fallback = `${namespace}.${tool} was rejected`;
		const error =
			normalized.value.error ?? normalized.value.message ?? fallback;
		if (isRecord(error) && typeof error.message === "string") {
			throw new Error(error.message);
		}
		const message =
			typeof error === "string" ? error : JSON.stringify(error)?.slice(0, 400);
		throw new Error(message ?? fallback);
	}
	return normalized.value as T;
}
