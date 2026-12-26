import * as z from "zod";
import { McpProxyError } from "../widgets/proxy";
import {
	agentBrowserFailure as failure,
	type agentBrowserClaims,
	matchesAgentBrowserGateway,
	readAgentBrowserGateway,
	readAgentBrowserRpcInput,
	type AgentBrowserGateway,
} from "./agent-browser-gateway";
import type {
	AgentAppFixture,
	AgentPageDocument,
} from "./agent-browser-documents";
import {
	appDetailPath,
	appIdentity,
	billingOverviewPath,
	configVersionWritePaths,
	fixturePaths,
	fixtureRead,
	membersPath,
	organizationBoundPaths,
	pageReads,
	principalStatusPath,
	principalsPath,
	readPaths,
	verificationBudgetWrites,
	workDashboardReads,
} from "./agent-browser-reads";

// A gateway result arrives in pages of about 12,000 characters, each a separate
// call against the agent's per-minute budget, so the sandbox sends it compressed.
const packResult = `async (value) => { const text = JSON.stringify(value); const bytes = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()); let binary = ""; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return { gzipBase64: btoa(binary) }; }`;

const openedWorkspace = z.object({
	workspace: z.object({ id: z.string(), organizationId: z.string() }),
});
const packed = z.object({ gzipBase64: z.string().min(1) });
const refusedChange = z.strictObject({ refused: z.string().min(1) });
const unpackedLimit = 4 * 1024 * 1024;

async function unpackResult(value: unknown): Promise<unknown> {
	const bytes = Uint8Array.from(atob(packed.parse(value).gzipBase64), (char) =>
		char.charCodeAt(0),
	);
	const reader = new Blob([bytes])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"))
		.getReader();
	const chunks: BlobPart[] = [];
	let size = 0;
	for (;;) {
		const { done, value: chunk } = await reader.read();
		if (done) break;
		size += chunk.byteLength;
		if (size > unpackedLimit) {
			await reader.cancel();
			throw new Error("Page result exceeds the browser limit");
		}
		chunks.push(new Uint8Array(chunk));
	}
	return JSON.parse(await new Blob(chunks).text());
}

/**
 * Whether this is one of the reads an agent page makes, a verification
 * fixture's status change, or a test-app change.
 */
export function isAgentPageRequest(
	url: URL,
	fixture?: AgentAppFixture | null,
): boolean {
	return (
		readPaths.has(url.pathname) ||
		(!url.search && verificationBudgetWrites.has(url.pathname)) ||
		url.pathname === principalStatusPath ||
		Boolean(fixture && !url.search && fixturePaths.has(url.pathname))
	);
}

/**
 * Opens an allowed page for a verified agent session and runs the page reads,
 * the test app's config-version changes and verification-fixture status
 * changes under that session's credential. Each document first runs a gateway
 * read for that page to verify access.
 */
export async function handleAgentBrowserPage(
	request: Request,
	url: URL,
	authorization: string,
	claims: NonNullable<ReturnType<typeof agentBrowserClaims>>,
	gateway?: AgentBrowserGateway,
	document: AgentPageDocument | null = null,
	fixture: AgentAppFixture | null = null,
): Promise<Response> {
	if (!document && !isAgentPageRequest(url, fixture))
		return failure(403, "FORBIDDEN", "This agent browser path is not allowed.");
	if (!gateway || !matchesAgentBrowserGateway(claims, gateway))
		return failure(
			401,
			"UNAUTHORIZED",
			"Agent session does not match this host.",
		);
	if (
		document
			? request.method !== "GET" && request.method !== "HEAD"
			: request.method !== "POST"
	)
		return failure(405, "METHOD_NOT_SUPPORTED", "Expected a page read.");

	const path = !document
		? url.pathname
		: "appId" in document
			? appDetailPath
			: "connectedAgents" in document
				? principalsPath
				: "team" in document
					? membersPath
					: "payments" in document
						? "/api/rpc/mcpPayments/listPolicies"
						: "billing" in document
							? billingOverviewPath
							: "sidebar" in document
								? "/api/rpc/osWorkspaces/gadgets/workApps"
								: "/api/rpc/osWorkspaces/workspaces/get";
	const write =
		!document &&
		(configVersionWritePaths.has(path) ||
			path === principalStatusPath ||
			verificationBudgetWrites.has(path));
	const read =
		fixture && fixturePaths.has(path)
			? await fixtureRead(path, fixture)
			: (await pageReads()).get(path)!;
	let code: string;
	try {
		const input = !read.input
			? {}
			: await read.input(
					!document
						? await readAgentBrowserRpcInput(request, url)
						: "appId" in document
							? { appId: document.appId }
							: "connectedAgents" in document
								? { organizationId: gateway.organizationId }
								: "team" in document
									? { organizationId: gateway.organizationId, limit: 1 }
									: "payments" in document
										? { limit: 1 }
										: "sidebar" in document
											? { limit: 1, sidebar: document.sidebar }
											: "workspaceId" in document
												? { workspaceId: document.workspaceId }
												: {},
				);
		if (
			organizationBoundPaths.has(path) &&
			(!("organizationId" in input) ||
				input.organizationId !== gateway.organizationId)
		)
			return failure(
				403,
				"FORBIDDEN",
				"The organization must match this host.",
			);
		const args = read.fields ? { ...input, _fields: read.fields } : input;
		const call = `await ${read.tool}(${JSON.stringify(args)})`;
		const keep =
			typeof read.keep === "function"
				? read.keep(input as Record<string, unknown>)
				: read.keep;
		const value = keep ? `(${keep})(${call})` : call;
		// A refused change, such as one waiting for approval, returns the
		// gateway's reason so the page can show it.
		code = write
			? `async () => { let value; try { value = ${value}; } catch (error) { return { refused: String(error?.message ?? error).slice(0, 500) }; } return await (${packResult})(value); }`
			: `async () => await (${packResult})(${value})`;
	} catch {
		return failure(400, "BAD_REQUEST", "Invalid page read.");
	}

	try {
		const result = await readAgentBrowserGateway(gateway, authorization, code);
		if (!result)
			return failure(403, "FORBIDDEN", "The agent could not read this page.");
		const refused = write && refusedChange.safeParse(result.value);
		if (refused && refused.success)
			return failure(403, "FORBIDDEN", refused.data.refused);
		const validated = await read.output(await unpackResult(result.value));
		if (validated.issues)
			return failure(
				503,
				"SERVICE_UNAVAILABLE",
				"The gateway returned an incomplete page result.",
			);
		const headers = {
			"Cache-Control": "private, no-store",
			"X-Tedix-Gateway-Execution-Id": result.executionId,
		};
		if (fixture && path === appDetailPath) {
			const { app } = appIdentity.parse(validated.value);
			if (
				app?.id !== fixture.appId ||
				app.organizationId !== gateway.organizationId
			)
				return failure(404, "NOT_FOUND", "Test app not found.");
			if (!document)
				return Response.json({ json: { app, tools: [] } }, { headers });
		}
		if (document && "workspaceId" in document) {
			const { workspace } = openedWorkspace.parse(validated.value);
			if (
				workspace.id !== document.workspaceId ||
				workspace.organizationId !== gateway.organizationId
			)
				return failure(404, "NOT_FOUND", "Workspace not found.");
		}
		if (document) return new Response(null, { status: 204, headers });
		return Response.json({ json: validated.value }, { headers });
	} catch (error) {
		if (error instanceof McpProxyError && error.status === 401)
			return failure(401, "UNAUTHORIZED", "Agent access refused or expired.");
		if (error instanceof McpProxyError && error.status === 403)
			return failure(403, "FORBIDDEN", "The agent could not read this page.");
		if (
			error instanceof McpProxyError &&
			error.status === 429 &&
			workDashboardReads.has(path)
		)
			return failure(
				429,
				"TOO_MANY_REQUESTS",
				"Too many Work requests. Wait a moment before refreshing.",
				{ retryable: false },
			);
		return failure(
			503,
			"SERVICE_UNAVAILABLE",
			"This page is temporarily unavailable.",
		);
	}
}
