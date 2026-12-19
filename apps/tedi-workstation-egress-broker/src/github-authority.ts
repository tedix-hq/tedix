import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import type { BrokerEnv } from "./broker-response";
import {
	ATTEMPT_ID_HEADER,
	GITHUB_INSTALLATION_ID_HEADER,
	GITHUB_REPOSITORY_ID_HEADER,
	LEASE_ID_HEADER,
	ORGANIZATION_ID_HEADER,
	ROUTE_ID_HEADER,
	TEDI_ID_HEADER,
	WORK_ITEM_ID_HEADER,
	WORKSTATION_ID_HEADER,
	requiredHeader,
	requiredPositiveIntegerHeader,
} from "./egress-headers";
import { githubRepositoryForRequest } from "./egress-policy";

const MINT_FAILURE_CODES = new Set([
	"github_repository_invalid",
	"github_app_unconfigured",
	"github_app_private_key_invalid",
	"github_app_token_invalid",
	"github_app_disabled",
	"github_app_scope_invalid",
	"github_app_installation_invalid",
]);

export function mintFailureReason(error: unknown): string {
	let message: unknown;
	try {
		message =
			error instanceof Error
				? Object.getOwnPropertyDescriptor(error, "message")?.value
				: undefined;
	} catch {
		return "github_app_mint_failed";
	}
	return typeof message === "string" &&
		(MINT_FAILURE_CODES.has(message) ||
			/^github_app_upstream_[1-5]\d{2}$/.test(message))
		? message
		: "github_app_mint_failed";
}

export type GitHubRequestContext = {
	attemptId: string;
	installationId: number;
	intent: "fetch" | "probe" | "push";
	leaseId: string;
	organizationId: string;
	repository: string;
	repositoryId: number;
	requestId: string;
	routeId: string;
	tediId: string;
	workItemId: string;
	workstationId: string;
};

export function githubContext(
	request: Request,
	url: URL,
): GitHubRequestContext | null {
	const attemptId = requiredHeader(request, ATTEMPT_ID_HEADER);
	const installationId = requiredPositiveIntegerHeader(
		request,
		GITHUB_INSTALLATION_ID_HEADER,
	);
	const leaseId = requiredHeader(request, LEASE_ID_HEADER);
	const organizationId = requiredHeader(request, ORGANIZATION_ID_HEADER);
	const repository = githubRepositoryForRequest(request);
	const repositoryId = requiredPositiveIntegerHeader(
		request,
		GITHUB_REPOSITORY_ID_HEADER,
	);
	const routeId = requiredHeader(request, ROUTE_ID_HEADER);
	const tediId = requiredHeader(request, TEDI_ID_HEADER);
	const workItemId = requiredHeader(request, WORK_ITEM_ID_HEADER);
	const workstationId = requiredHeader(request, WORKSTATION_ID_HEADER);
	if (
		!attemptId ||
		!installationId ||
		!leaseId ||
		!organizationId ||
		!repository ||
		!repositoryId ||
		!routeId ||
		!tediId ||
		!workItemId ||
		!workstationId
	)
		return null;
	const intent =
		url.hostname === "api.github.com"
			? "probe"
			: url.searchParams.get("service") === "git-receive-pack" ||
				  url.pathname.endsWith("/git-receive-pack")
				? "push"
				: "fetch";
	return {
		attemptId,
		installationId,
		intent,
		leaseId,
		organizationId,
		repository,
		repositoryId,
		requestId: crypto.randomUUID(),
		routeId,
		tediId,
		workItemId,
		workstationId,
	};
}

export async function recordGitHubAudit(
	env: BrokerEnv,
	context: GitHubRequestContext,
	action: string,
	metadata: Record<string, unknown>,
): Promise<void> {
	if (!env.API_SERVICE) {
		throw new Error("github_app_audit_context_missing");
	}
	await callRpc(
		"audit/createEvent",
		{
			action,
			actorId: context.tediId,
			actorType: "tedi",
			metadata: {
				attemptId: context.attemptId,
				installationId: context.installationId,
				intent: context.intent,
				leaseId: context.leaseId,
				permissions: { contents: "write" },
				repositoryId: context.repositoryId,
				repositoryName: context.repository,
				requestId: context.requestId,
				routeId: context.routeId,
				tokenTtlSeconds: 3600,
				workItemId: context.workItemId,
				workstationId: context.workstationId,
				...metadata,
			},
			organizationId: context.organizationId,
			resourceId: context.repository,
			resourceType: "github_repository",
		},
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			headers: {
				Accept: "application/json",
				"X-Service-Binding": "true",
				"X-Tedix-Caller": "tedi-workstation-egress-broker",
				"X-Tedix-Org-Id": context.organizationId,
				"X-Tedix-Tedi-Id": context.tediId,
			},
			timeoutMs: 10_000,
		},
	);
}

export async function authorizeGitHubRequest(
	env: BrokerEnv,
	context: GitHubRequestContext,
): Promise<string | null> {
	if (!env.TEDI_SERVICE) return "authority_service_unavailable";
	const response = await env.TEDI_SERVICE.fetch(
		new Request("https://tedi/internal/workstation/github/authorize", {
			body: JSON.stringify(context),
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			method: "POST",
		}),
	);
	const body = (await response.json().catch(() => null)) as {
		authorized?: boolean;
		reason?: string;
	} | null;
	return response.ok && body?.authorized === true
		? null
		: (body?.reason ?? `authority_http_${response.status}`);
}
