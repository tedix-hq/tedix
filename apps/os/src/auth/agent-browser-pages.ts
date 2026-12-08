import type { OsSidebarPage } from "@tedix/api-contract/schemas/os-workspaces";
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

/** Sidebar pages an agent can open, with the filters each keeps in its address. */
const documents = new Map<string, { page: OsSidebarPage; search: string[] }>([
	["/computers", { page: "computers", search: [] }],
	["/computers/limits", { page: "computers", search: ["full", "resourceKey"] }],
	["/usage", { page: "usage", search: [] }],
]);

/** The sidebar page an agent may open at this address, or null. */
export function agentSidebarDocument(url: URL): OsSidebarPage | null {
	const document = documents.get(url.pathname);
	if (!document) return null;
	for (const key of url.searchParams.keys())
		if (!document.search.includes(key)) return null;
	return document.page;
}

// These run inside the gateway sandbox. A gateway result arrives in pages of
// about 12,000 characters, each a separate call against the agent's
// per-minute budget, so a read drops fields its page never shows and is sent
// gzip-compressed. The OS unpacks it and checks it against the contract.
const keepReadProviders = `(result) => ({ ...result, data: result.data.map((row) => row.duty?.providers ? { ...row, duty: { ...row.duty, providers: row.duty.providers.map(({ id, name, connected, planUsage }) => ({ id, name, connected, planUsage })) } } : row) })`;
const packResult = `async (value) => { const text = JSON.stringify(value); const bytes = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()); let binary = ""; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return { gzipBase64: btoa(binary) }; }`;
const keepReadAttemptMetadata = `(result) => { const pick = (value, keys) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]])) : undefined; return { ...result, data: result.data.map((row) => { const source = row.attempt.metadata; const metadata = pick(source, ["agentHarness", "host", "agentSession", "machineName", "runnerSubscription"]) ?? {}; const runnerMetrics = pick(source?.runnerMetrics, ["subscription"]); const routing = pick(source?.routing, ["executor", "modelProvider", "providerKey"]); if (runnerMetrics) metadata.runnerMetrics = runnerMetrics; if (routing) metadata.routing = routing; return { ...row, attempt: { ...row.attempt, metadata } }; }) }; }`;

type Validate = (
	value: unknown,
) => ReturnType<z.ZodType["~standard"]["validate"]>;
type Read = {
	tool: string;
	/** Absent for a procedure without input; its request body is ignored. */
	input?: (raw: unknown) => Promise<object>;
	output: Validate;
	keep?: string;
};

async function contractInput(schema: { validate: Validate }, raw: unknown) {
	const validated = await schema.validate(raw);
	if (validated.issues) throw new Error("Invalid page read");
	return (validated.value ?? {}) as Record<string, unknown>;
}

/** The OS RPCs these pages make, each mapped to one gateway read. */
async function pageReads(): Promise<Map<string, Read>> {
	const [
		{ osWorkspacesContract },
		{ dispatcherHealthContract },
		{ workItemsContract },
		{ billingContract },
	] = await Promise.all([
		import("@tedix/api-contract/contracts/os-workspaces"),
		import("@tedix/api-contract/contracts/dispatcher-health"),
		import("@tedix/api-contract/contracts/work-items"),
		import("@tedix/api-contract/contracts/billing"),
	]);
	const workApps = osWorkspacesContract.gadgets.workApps["~orpc"];
	const health = dispatcherHealthContract.list["~orpc"];
	const attempts = workItemsContract.listAttemptProjection["~orpc"];
	const pools = workItemsContract.listResourcePools["~orpc"];
	const usage = billingContract.getAgentUsage["~orpc"];
	return new Map<string, Read>([
		[
			"/api/rpc/osWorkspaces/gadgets/workApps",
			{
				tool: "os.list_work_apps",
				input: (raw) =>
					contractInput(workApps.inputSchemas![0]!["~standard"], raw),
				output: workApps.outputSchemas![0]!["~standard"].validate,
			},
		],
		[
			"/api/rpc/dispatcherHealth/list",
			{
				tool: "dispatcher.list_dispatcher_health",
				output: health.outputSchemas![0]!["~standard"].validate,
				keep: keepReadProviders,
			},
		],
		[
			"/api/rpc/workItems/listAttemptProjection",
			{
				tool: "work.list_attempt_projection",
				input: async (raw) => {
					const input = await contractInput(
						attempts.inputSchemas![0]!["~standard"],
						raw,
					);
					// Lane state is the bulk of an attempt and this page does not show it.
					return { ...input, includeLaneState: false };
				},
				output: attempts.outputSchemas![0]!["~standard"].validate,
				keep: keepReadAttemptMetadata,
			},
		],
		[
			"/api/rpc/workItems/listResourcePools",
			{
				tool: "work.list_work_resource_pools",
				input: (raw) =>
					contractInput(pools.inputSchemas![0]!["~standard"], raw),
				output: pools.outputSchemas![0]!["~standard"].validate,
			},
		],
		[
			"/api/rpc/billing/getAgentUsage",
			{
				tool: "billing.get_agent_usage",
				input: (raw) =>
					contractInput(usage.inputSchemas![0]!["~standard"], raw),
				output: usage.outputSchemas![0]!["~standard"].validate,
			},
		],
	]);
}

const readPaths = new Set([
	"/api/rpc/osWorkspaces/gadgets/workApps",
	"/api/rpc/dispatcherHealth/list",
	"/api/rpc/workItems/listAttemptProjection",
	"/api/rpc/workItems/listResourcePools",
	"/api/rpc/billing/getAgentUsage",
]);

const packed = z.object({ gzipBase64: z.string().min(1) });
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

/** Whether this is one of the reads the Computers, Limits or Usage page makes. */
export function isAgentPageRead(url: URL): boolean {
	return readPaths.has(url.pathname);
}

/**
 * Opens Computers, Limits or Usage for a verified agent session, and runs the
 * page's own reads as gateway tool calls under that session's credential. A
 * document load first checks which app the organization placed on the page.
 */
export async function handleAgentBrowserPage(
	request: Request,
	url: URL,
	authorization: string,
	claims: NonNullable<ReturnType<typeof agentBrowserClaims>>,
	gateway?: AgentBrowserGateway,
	document: OsSidebarPage | null = null,
): Promise<Response> {
	if (!document && !isAgentPageRead(url))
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

	const reads = await pageReads();
	const read = reads.get(
		document ? "/api/rpc/osWorkspaces/gadgets/workApps" : url.pathname,
	)!;
	let code: string;
	try {
		const input = !read.input
			? {}
			: await read.input(
					document
						? { limit: 1, sidebar: document }
						: await readAgentBrowserRpcInput(request, url),
				);
		const call = `await ${read.tool}(${JSON.stringify(input)})`;
		const value = read.keep ? `(${read.keep})(${call})` : call;
		code = `async () => await (${packResult})(${value})`;
	} catch {
		return failure(400, "BAD_REQUEST", "Invalid page read.");
	}

	try {
		const result = await readAgentBrowserGateway(gateway, authorization, code);
		if (!result)
			return failure(403, "FORBIDDEN", "The agent could not read this page.");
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
		if (document) return new Response(null, { status: 204, headers });
		return Response.json({ json: validated.value }, { headers });
	} catch (error) {
		if (error instanceof McpProxyError && error.status === 401)
			return failure(401, "UNAUTHORIZED", "Agent access refused or expired.");
		if (error instanceof McpProxyError && error.status === 403)
			return failure(403, "FORBIDDEN", "The agent could not read this page.");
		return failure(
			503,
			"SERVICE_UNAVAILABLE",
			"This page is temporarily unavailable.",
		);
	}
}
