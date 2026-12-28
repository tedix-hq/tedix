import type { LanguageModel } from "ai";
import type { DbClient } from "@tedix/db/client";
import { planDocumentCreate } from "./document-create-plan";
import {
	kernelSpanContext,
	type KernelGatewayContext,
	type KernelExecutionAttempt,
} from "./gateway-attribution";
import { selectJevAction } from "./jev-action-selection";
import { flatAbortSignal } from "./llm-guard";
import { planWriteCall } from "./write-call-plan";
import {
	codeModeCanonicalDescribeParams,
	codeModeDiscoveryParams,
	codeModeDescribeParams,
	isCodeModeCatalog,
	type KernelWriteTransport,
	parseCodeModeCatalog,
	parseDescribedCatalog,
	writeDiscoveryQuery,
} from "./write-codemode";
import type { EditTarget } from "./write-edit-target";
import type {
	KernelWriteProposalDeclined,
	KernelWriteProposalStage,
	WriteProposalEnv,
} from "./write-proposal";
import {
	cachedWriteCatalog,
	mcpCall,
	type CanonicalLookupOutcome,
} from "./write-proposal-catalog";
import {
	CREATE_OUTPUT_TOOL,
	EXTERNAL_OFFICE_PROVIDER_RE,
	matchesCanonicalWriteTool,
	preferredToolForCapability,
} from "./write-tool-intent";
import {
	isWriteCapable,
	MAX_CATALOG_TOOLS,
	orderWriteToolCatalog,
	renderWriteToolCatalog,
	type McpTool,
	type ToolParamDefaults,
} from "./write-tool-policy";

/** Leading catalog entries whose schemas are fetched during selection. */
const PREFETCH_DESCRIBE_COUNT = 3;

export async function selectWriteTool(args: {
	db: DbClient;
	env: WriteProposalEnv;
	organizationId: string;
	actingUserId?: string;
	gatewayContext?: KernelGatewayContext;
	onExecutionAttempts?: (attempts: readonly KernelExecutionAttempt[]) => void;
	onStage?: (stage: KernelWriteProposalStage) => void;
	content: string;
	model: LanguageModel;
	timeoutMs: number;
	provider: { slug: string; paramDefaults: ToolParamDefaults | null };
	host: string;
	capability: string | null;
	canonical: string | null;
	isWorkCreate: boolean;
	editTargetPromise: Promise<EditTarget>;
	decline: (declined: KernelWriteProposalDeclined) => null;
	canonicalDecline: (outcome: CanonicalLookupOutcome) => null;
}) {
	const {
		db,
		env,
		organizationId,
		actingUserId,
		content,
		model,
		timeoutMs,
		provider,
		host,
		capability,
		canonical,
		isWorkCreate,
		editTargetPromise,
		decline,
		canonicalDecline,
	} = args;
	const cacheKey = `${organizationId}|${host}|${actingUserId ?? ""}`;
	// A known primitive needs no catalog search and no selection pass: one
	// Code Mode call resolves and describes it. A successful authorized call
	// proves this transport works; it need not wait for a separate tools/list.
	// Other capabilities can fall through to the full catalog path.
	let lookupOutcome: CanonicalLookupOutcome = "not_found";
	// A large schema (apps.update_app's is ~30k chars) comes back as a kept
	// result handle; page it instead of reading "no schema".
	const readPage = (params: Record<string, unknown>) =>
		mcpCall(env, host, organizationId, "tools/call", params, actingUserId);
	const describeCanonical = async () =>
		parseDescribedCatalog(
			await mcpCall(
				env,
				host,
				organizationId,
				"tools/call",
				codeModeCanonicalDescribeParams(canonical!),
				actingUserId,
				(outcome) => {
					lookupOutcome = outcome;
				},
				isWorkCreate ? Math.min(timeoutMs, 30_000) : undefined,
			),
			readPage,
		);
	// Revalidate Work under this member on every turn; cached catalogs are not authority.
	const canonicalPromise = canonical
		? (isWorkCreate
				? describeCanonical()
				: cachedWriteCatalog(
						`${cacheKey}|canonical|${canonical}`,
						describeCanonical,
					)
			).catch(() => [] as McpTool[])
		: null;
	// An explicit document create fixes the tool, title and destination; only
	// the body needs the model, and it does not read the schema. Draft it while
	// the describe call runs (up to ~10 s on a cold isolate). The draft is
	// still validated against the described schema before anything is proposed.
	const documentDraft =
		canonical === CREATE_OUTPUT_TOOL
			? planDocumentCreate({
					content,
					toolName: CREATE_OUTPUT_TOOL,
					model,
					abortSignal: flatAbortSignal(timeoutMs),
					span: kernelSpanContext({
						organizationId,
						source: "write_proposal",
					}),
				})
			: undefined;
	// Unused when the describe falls through to another tool.
	documentDraft?.catch(() => {});
	const canonicalEntries = canonicalPromise ? await canonicalPromise : [];
	const describedTool = canonicalEntries.find(
		(tool) => canonical && matchesCanonicalWriteTool(tool.name, canonical),
	);
	const canonicalTool =
		describedTool &&
		(isWorkCreate
			? describedTool.authorized === true
			: describedTool.authorized !== false) &&
		describedTool.inputSchema &&
		isWriteCapable(describedTool)
			? describedTool
			: undefined;
	if (isWorkCreate && !canonicalTool) {
		return canonicalDecline(
			describedTool?.authorized === false
				? "unauthorized"
				: describedTool && describedTool.authorized !== true
					? "authorization_unknown"
					: describedTool && !describedTool.inputSchema
						? "schema_missing"
						: describedTool
							? "read_only"
							: lookupOutcome,
		);
	}
	if (canonicalTool) {
		args.onStage?.("writeCatalogReady");
		args.onStage?.("writeToolSelected");
		return {
			exactTool: canonicalTool,
			transport: "codemode" as const,
			documentDraft,
		};
	}
	const listedTools = await cachedWriteCatalog(
		`${cacheKey}|tools/list`,
		async () =>
			(
				(await mcpCall(
					env,
					host,
					organizationId,
					"tools/list",
					{},
					actingUserId,
				)) as { tools?: McpTool[] } | null
			)?.tools ?? [],
	);
	const transport: KernelWriteTransport = isCodeModeCatalog(listedTools)
		? "codemode"
		: "direct";
	// Editing a Tedix output ("append a paragraph to this document") often
	// routes with no capability, and the request's own words rank other
	// providers' patch tools first. Search for the output's edit tools.
	const editTarget = await editTargetPromise;
	const editKind =
		editTarget.status === "found"
			? editTarget.kind
			: editTarget.status === "ambiguous" && editTarget.namesSheet
				? "sheet"
				: null;
	const discoveryQuery =
		editKind && !EXTERNAL_OFFICE_PROVIDER_RE.test(content)
			? `os output ${editKind} edit`
			: writeDiscoveryQuery({ capability, content });
	const tools =
		transport === "codemode"
			? await cachedWriteCatalog(
					`${cacheKey}|search|${discoveryQuery}`,
					async () =>
						parseCodeModeCatalog(
							await mcpCall(
								env,
								host,
								organizationId,
								"tools/call",
								codeModeDiscoveryParams(discoveryQuery),
								actingUserId,
							),
						),
				)
			: listedTools;
	// The model sees only write-capable tools — read-only tools never enter
	// the write planner's catalog.
	const writes = tools.filter(isWriteCapable);
	if (writes.length === 0) {
		console.warn("[kernel.writeProposal] no write-capable tools", {
			slug: provider.slug,
			toolCount: tools.length,
		});
		return decline({
			stage: "no_write_tools",
			detail: `${provider.slug} toolCount=${tools.length}`,
		});
	}
	args.onStage?.("writeCatalogReady");
	const preferred = preferredToolForCapability(writes, capability, content);
	const catalog = orderWriteToolCatalog(writes).slice(0, MAX_CATALOG_TOOLS);
	// The exact schema comes from a second Code Mode call after selection
	// (6–8 s cold). Describe the leading candidates while the selection
	// passes run; the pick is usually among them.
	const describes = new Map<string, Promise<McpTool[]>>();
	const describe = (name: string): Promise<McpTool[]> => {
		let pending = describes.get(name);
		if (!pending) {
			pending = cachedWriteCatalog(`${cacheKey}|describe|${name}`, async () =>
				parseDescribedCatalog(
					await mcpCall(
						env,
						host,
						organizationId,
						"tools/call",
						codeModeDescribeParams(name),
						actingUserId,
					),
					readPage,
				),
			).catch(() => [] as McpTool[]);
			describes.set(name, pending);
		}
		return pending;
	};
	if (transport === "codemode" && !preferred) {
		for (const tool of catalog.slice(0, PREFETCH_DESCRIBE_COUNT))
			void describe(tool.name);
	}
	let selected: { toolName: string | null; reason: string } = preferred
		? { toolName: preferred.name, reason: "selected" }
		: await selectJevAction({
				db,
				env,
				context: { ...args.gatewayContext, organizationId },
				onExecutionAttempts: args.onExecutionAttempts,
				content,
				candidates: catalog.map((tool) => ({
					id: tool.name,
					description: renderWriteToolCatalog([tool]),
				})),
				timeoutMs,
			});
	// Jev is a fast path, not a gate: live it answered none, uncertain or
	// unavailable for "create one Work item in project X" with
	// create_work_items first in the catalog. Any abstention falls through to
	// the write planner over the same bounded catalog; it can still answer
	// NONE (including for several writes), and its pick is re-validated
	// against the exact schema and approved by a human.
	if (!selected.toolName && selected.reason !== "invalid_candidates") {
		const pick = await planWriteCall({
			conversationId: args.gatewayContext?.sessionKey,
			editTarget: editTarget.status === "found" ? editTarget.body : null,
			content,
			capability,
			tools: catalog,
			selectionOnly: true,
			model,
			paramDefaults: provider.paramDefaults,
			timeoutMs,
			span: kernelSpanContext({
				organizationId,
				source: "write_selection",
			}),
		});
		selected = catalog.some((tool) => tool.name === pick?.toolName)
			? { toolName: pick!.toolName, reason: "planner_selected" }
			: { toolName: null, reason: `${selected.reason}, planner=none` };
	}
	if (!selected.toolName) {
		// Jev declined, was uncertain, or was unavailable — previously the
		// only fully silent gate, which made live diagnosis tail-dependent.
		console.warn("[kernel.writeProposal] planner declined", {
			slug: provider.slug,
			writeToolCount: writes.length,
		});
		return decline({
			stage: "planner_declined",
			detail: `${provider.slug} actionSelection=${selected.reason} writeToolCount=${writes.length}`,
		});
	}
	args.onStage?.("writeToolSelected");
	const candidate = writes.find((tool) => tool.name === selected.toolName);
	if (!candidate)
		return decline({
			stage: "validation_failed",
			detail: "Selected tool is not in the write catalog",
		});
	const exactTool =
		transport === "codemode"
			? (await describe(candidate.name)).find(
					(tool) => tool.name === candidate.name,
				)
			: candidate;
	return { exactTool, transport, documentDraft };
}
