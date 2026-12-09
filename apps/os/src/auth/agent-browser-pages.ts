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

const uuid = z.uuid();
const workspaceDocument = /^\/workspace\/([^/]+)$/;
const workspaceSearch: Record<string, (value: string) => boolean> = {
	pane: (value) => value === "work",
	workView: (value) => ["list", "board", "timeline"].includes(value),
	workProject: (value) => uuid.safeParse(value).success,
};

/**
 * The Workspace whose Work panel an agent may open at this address, or null.
 * Only the Work panel opens: its view and one linked project may be named.
 */
export function agentWorkspaceDocument(url: URL): string | null {
	const id = workspaceDocument.exec(url.pathname)?.[1];
	if (!id || !uuid.safeParse(id).success) return null;
	if (url.searchParams.get("pane") !== "work") return null;
	for (const [key, value] of url.searchParams) {
		const allowed = workspaceSearch[key];
		if (!allowed?.(value) || url.searchParams.getAll(key).length !== 1)
			return null;
	}
	return id.toLowerCase();
}

/** A page an agent may open: a sidebar page or a Workspace's Work panel. */
export type AgentPageDocument =
	| { sidebar: OsSidebarPage }
	| { workspaceId: string };

// These run inside the gateway sandbox. A gateway result arrives in pages of
// about 12,000 characters, each a separate call against the agent's
// per-minute budget, so a read drops fields its page never shows and is sent
// gzip-compressed. The OS unpacks it and checks it against the contract.
const keepReadProviders = `(result) => ({ ...result, data: result.data.map((row) => row.duty?.providers ? { ...row, duty: { ...row.duty, providers: row.duty.providers.map(({ id, name, connected, planUsage }) => ({ id, name, connected, planUsage })) } } : row) })`;
const packResult = `async (value) => { const text = JSON.stringify(value); const bytes = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()); let binary = ""; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return { gzipBase64: btoa(binary) }; }`;
// The Work panel never shows a Work Item's or project's description or
// project metadata, and they are most of each page.
const dropWorkItemDescriptions = `(result) => ({ ...result, data: result.data.map((item) => ({ ...item, description: null })) })`;
const dropProjectText = `(project) => ({ ...project, description: null, metadata: null })`;
const dropProjectListText = `(result) => ({ ...result, data: result.data.map(${dropProjectText}) })`;
const keepReadAttemptMetadata = `(result) => { const pick = (value, keys) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]])) : undefined; return { ...result, data: result.data.map((row) => { const source = row.attempt.metadata; const metadata = pick(source, ["agentHarness", "host", "agentSession", "machineName", "runnerSubscription"]) ?? {}; const runnerMetrics = pick(source?.runnerMetrics, ["subscription"]); const routing = pick(source?.routing, ["executor", "modelProvider", "providerKey"]); if (runnerMetrics) metadata.runnerMetrics = runnerMetrics; if (routing) metadata.routing = routing; return { ...row, attempt: { ...row.attempt, metadata } }; }) }; }`;

type Validate = (
	value: unknown,
) => ReturnType<z.ZodType["~standard"]["validate"]>;
type Read = {
	tool: string;
	/** Absent for a procedure without input; its request body is ignored. */
	input?: (raw: unknown) => Promise<object>;
	output: Validate;
	/** A projection the gateway runs before packing, chosen per input. */
	keep?: string | ((input: Record<string, unknown>) => string | undefined);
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
		{ projectsContract },
	] = await Promise.all([
		import("@tedix/api-contract/contracts/os-workspaces"),
		import("@tedix/api-contract/contracts/dispatcher-health"),
		import("@tedix/api-contract/contracts/work-items"),
		import("@tedix/api-contract/contracts/billing"),
		import("@tedix/api-contract/contracts/projects"),
	]);
	const workApps = osWorkspacesContract.gadgets.workApps["~orpc"];
	const health = dispatcherHealthContract.list["~orpc"];
	const attempts = workItemsContract.listAttemptProjection["~orpc"];
	const pools = workItemsContract.listResourcePools["~orpc"];
	const usage = billingContract.getAgentUsage["~orpc"];
	const read = (
		tool: string,
		procedure: {
			inputSchemas?: readonly { "~standard": { validate: Validate } }[];
			outputSchemas?: readonly { "~standard": { validate: Validate } }[];
		},
		keep?: string,
	): Read => ({
		tool,
		input: (raw) =>
			contractInput(procedure.inputSchemas![0]!["~standard"], raw),
		output: procedure.outputSchemas![0]!["~standard"].validate,
		keep,
	});
	const workItems = workItemsContract.list["~orpc"];
	const workItemsListArgs = z.looseObject({
		projectId: z.string().optional(),
		limit: z.number().optional(),
	});
	return new Map<string, Read>([
		// The Workspace Work panel: the Workspace, its linked projects, and
		// each project's Work, epics and running Attempts.
		[
			"/api/rpc/osWorkspaces/workspaces/list",
			read(
				"os.list_os_workspaces",
				osWorkspacesContract.workspaces.list["~orpc"],
			),
		],
		[
			"/api/rpc/osWorkspaces/workspaces/get",
			read("os.get_os_workspace", osWorkspacesContract.workspaces.get["~orpc"]),
		],
		[
			"/api/rpc/osWorkspaces/work/listProjects",
			read(
				"os.work_list_projects",
				osWorkspacesContract.work.listProjects["~orpc"],
			),
		],
		[
			"/api/rpc/projects/list",
			read(
				"projects.list_projects",
				projectsContract.list["~orpc"],
				dropProjectListText,
			),
		],
		[
			"/api/rpc/projects/get",
			read(
				"projects.get_project",
				projectsContract.get["~orpc"],
				dropProjectText,
			),
		],
		[
			"/api/rpc/workItems/listCases",
			read("work.list_work_cases", workItemsContract.listCases["~orpc"]),
		],
		[
			"/api/rpc/workItems/list",
			{
				tool: "work.list_work_items",
				input: async (raw) => {
					const input = workItemsListArgs.parse(
						await contractInput(workItems.inputSchemas![0]!["~standard"], raw),
					);
					// The Work page shows at most 10 items; the Work panel pages one
					// project 100 at a time.
					const limit = input.projectId
						? Math.min(input.limit ?? 100, 100)
						: Math.min(input.limit ?? 10, 10);
					return { ...input, _fields: ["data", "pagination"], limit };
				},
				output: workItems.outputSchemas![0]!["~standard"].validate,
				keep: (input) =>
					input.projectId ? dropWorkItemDescriptions : undefined,
			},
		],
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
	"/api/rpc/osWorkspaces/workspaces/list",
	"/api/rpc/osWorkspaces/workspaces/get",
	"/api/rpc/osWorkspaces/work/listProjects",
	"/api/rpc/projects/list",
	"/api/rpc/projects/get",
	"/api/rpc/workItems/listCases",
	"/api/rpc/workItems/list",
	"/api/rpc/osWorkspaces/gadgets/workApps",
	"/api/rpc/dispatcherHealth/list",
	"/api/rpc/workItems/listAttemptProjection",
	"/api/rpc/workItems/listResourcePools",
	"/api/rpc/billing/getAgentUsage",
]);

const openedWorkspace = z.object({
	workspace: z.object({ id: z.string(), organizationId: z.string() }),
});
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

/** Whether this is one of the reads an agent page makes. */
export function isAgentPageRead(url: URL): boolean {
	return readPaths.has(url.pathname);
}

/**
 * Opens Computers, Limits, Usage or a Workspace's Work panel for a verified
 * agent session, and runs the page's own reads as gateway tool calls under
 * that session's credential. A sidebar page load first checks which app the
 * organization placed on the page; a Workspace load first reads the Workspace.
 */
export async function handleAgentBrowserPage(
	request: Request,
	url: URL,
	authorization: string,
	claims: NonNullable<ReturnType<typeof agentBrowserClaims>>,
	gateway?: AgentBrowserGateway,
	document: AgentPageDocument | null = null,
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
		!document
			? url.pathname
			: "sidebar" in document
				? "/api/rpc/osWorkspaces/gadgets/workApps"
				: "/api/rpc/osWorkspaces/workspaces/get",
	)!;
	let code: string;
	try {
		const input = !read.input
			? {}
			: await read.input(
					!document
						? await readAgentBrowserRpcInput(request, url)
						: "sidebar" in document
							? { limit: 1, sidebar: document.sidebar }
							: { workspaceId: document.workspaceId },
				);
		const call = `await ${read.tool}(${JSON.stringify(input)})`;
		const keep =
			typeof read.keep === "function"
				? read.keep(input as Record<string, unknown>)
				: read.keep;
		const value = keep ? `(${keep})(${call})` : call;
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
		return failure(
			503,
			"SERVICE_UNAVAILABLE",
			"This page is temporarily unavailable.",
		);
	}
}
