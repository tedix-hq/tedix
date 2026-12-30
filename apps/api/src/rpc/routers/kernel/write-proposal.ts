import { sha256Hex } from "@tedix/worker-kit/crypto";
/**
 * Kernel — approved-write proposal planner (v1, "propose_tool_write").
 *
 * When the route planner decides `propose_tool_write`, this module plans the
 * one concrete provider write call that a human will approve before anything
 * executes: mutating or high-impact tools must produce approval cards before
 * execution. It catalogs direct providers with `tools/list`
 * and aggregate providers with Code Mode discovery, filters to write-capable
 * tools, and selects one tool before constructing arguments against its exact input
 * schema. The caller records an audited `tedi_approval_requests` row before
 * execution in `write-executor.ts`, either approved by policy or held for a human.
 *
 * Safety model:
 *  - discovery never executes a provider tool, and the model only ever sees
 *    write-capable tools: only a declared read-only tool is filtered out, and an
 *    undeclared tool is admitted (and therefore gated) rather than silently
 *    dropped — see {@link isWriteCapable};
 *  - there is no heuristic fallback pick: a mutating call is only ever
 *    selected by Jev and constructed by the validated generative pass, never by name matching;
 *  - the pick is re-validated against the same write list (an invented
 *    toolName fails), undeclared args are dropped, verified tenant defaults
 *    override model-supplied identifiers, every required param must be
 *    present, nested input constraints are validated, and the args are size-capped;
 *  - Fail-soft: every failure returns `null`, so the orchestrator keeps
 *    the recommendation-text behavior.
 *
 * Identity (docs/engineering/product/tedix-os.md): every MCP
 * request is org-scoped service-binding (`X-Service-Binding` + `X-Tedix-Org-Id`,
 * no tediId) and carries `X-Tedix-Kernel: true` — apps/mcp maps it to the
 * `kernel` audit actor (subjectUserId = initiating human) so proposal
 * catalog calls are attributable to the kernel, not generic service.
 *
 * The write layer owns its MCP transport and provider-resolution helpers.
 */

import type { ApprovalEditableField } from "@tedix/api-contract/schemas/approval-edits";
import { parseToolPolicyMetadata } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { KernelWriteRiskTier } from "@tedix/api-contract/utils/kernel-write-approval";
import { deriveApprovalEditableFields } from "@tedix/api-contract/utils/approval-edits";
import {
	wireDeclaredToolClass,
	type DeclaredToolClass,
} from "@tedix/api-contract/utils/tool-declared-class";
import { TOOL_ADDRESS_PROBLEM_META } from "@tedix/mcp-shared/tool-address";
import type { DbClient } from "@tedix/db/client";
import type { LanguageModel } from "ai";
import { buildMcpHost } from "../../../lib/mcp-client";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type {
	KernelGatewayContext,
	KernelExecutionAttempt,
} from "./gateway-attribution";
import type { JevActionEnv } from "./jev-action-selection";
import type { KernelRouteDecision } from "./route-schema";
import { workCreateProjectName } from "./work-create-projects";
import type { KernelWriteTransport } from "./write-codemode";
import {
	readEditTargetOutput,
	type EditTarget,
	type EditTargetMatch,
} from "./write-edit-target";
import {
	planWriteArguments,
	readFactoryPreview,
} from "./write-proposal-arguments";
import {
	resolveProviderApp,
	type CanonicalLookupOutcome,
} from "./write-proposal-catalog";
import { selectWriteTool } from "./write-proposal-selection";
import {
	canonicalWriteToolName,
	correctWriteRoute,
	EXTERNAL_OFFICE_PROVIDER_RE,
	OUTPUT_EDIT_TOOLS,
} from "./write-tool-intent";
import { isWriteCapable, type McpTool } from "./write-tool-policy";

export interface WriteProposalEnv extends JevActionEnv {
	MCP_SERVICE?: {
		fetch: (input: string, init?: RequestInit) => Promise<Response>;
	};
	MCP_URL?: string;
	/** Accepted by apps/mcp as the internal service-binding principal. */
	PLATFORM_SERVICE_TOKEN?: string;
}

/** The concrete, validated write call a human is asked to approve. */
export interface KernelWriteProposal {
	/** Resolved provider slug (e.g. "globex-tedix"), not the routed alias. */
	appSlug: string;
	toolName: string;
	args: Record<string, unknown>;
	/** Canonical title, only when the validated call edits the read output. */
	outputTitle?: string;
	/** The destination project's name, for a Work-item create card. */
	destinationTitle?: string;
	/**
	 * Further Work items created by the same approved call, in order. Only
	 * the Work-creation tool batches; every entry passed the same validation.
	 */
	additionalArgs?: Record<string, unknown>[];
	/** One-sentence model rationale for the operator-facing card (untrusted). */
	reasoning: string | null;
	/**
	 * Coarse risk classification of the chosen tool — drives the write-tier
	 * auto-approve gate (`decideKernelWriteApproval`). A `high`-risk write is
	 * never policy-auto-approved; see {@link classifyWriteRisk}.
	 */
	riskTier: KernelWriteRiskTier;
	/** The tool's declared class, when an owner or reviewed code stated one. */
	declaredClass?: DeclaredToolClass;
	connectionBinding?: string;
	/** Raw MCP tool or an aggregate Code Mode callable. */
	transport?: KernelWriteTransport;
	/** Inputs the approver may change before approving, from the tool schema. */
	editableFields?: ApprovalEditableField[];
}

const WRITE_GENERATION_TIMEOUT_MS = 120_000;

/** Write-planning boundaries stamped on the turn's stage timings. */
export type KernelWriteProposalStage =
	| "writeCatalogReady"
	| "writeToolSelected"
	| "writeSchemaReady"
	| "writeArgumentsReady";

/** Why a write proposal was declined (persisted on the run for diagnosis). */
export interface KernelWriteProposalDeclined {
	stage:
		| "missing_inputs"
		| "no_provider"
		| "no_write_tools"
		| "planner_declined"
		| "canonical_unavailable"
		| "address_uncallable"
		| "validation_failed"
		| "factory_preview"
		| "edit_target_unreadable"
		| "edit_target_ambiguous"
		| "error";
	detail?: string;
	/** The tool's own refusal, safe to show the operator (bounded, no trace). */
	reason?: string;
	preview?: string;
	invalidFields?: string[];
	/** The sheets that share the title the person named. */
	editTargetMatches?: { title: string; matches: EditTargetMatch[] };
	canonicalLookup?: {
		capability: "work_items.create";
		tool: "work.create_work_items";
		outcome: CanonicalLookupOutcome;
	};
}

/**
 * Why this write must stop at its edit target, or null. A tool fixed by the
 * route that does not edit an output (a create, a run) never needs one. For
 * the rest a failed read always stops. A shared title stops when the request
 * calls it an existing sheet and names no external office provider, whichever
 * tool was chosen. Otherwise it stops only when the chosen tool changes an
 * existing output: `titled "X"` can also name a new item, or a document or
 * presentation with the same title as two sheets.
 */
function editTargetProblem(
	target: EditTarget,
	canonical: string | null,
	tool: McpTool | undefined,
	content: string,
): KernelWriteProposalDeclined | null {
	if (canonical && !OUTPUT_EDIT_TOOLS.has(canonical)) return null;
	if (target.status === "unreadable")
		return { stage: "edit_target_unreadable" };
	if (
		target.status === "ambiguous" &&
		((target.namesSheet &&
			// A provider's name inside the title is not a choice of provider.
			!EXTERNAL_OFFICE_PROVIDER_RE.test(content.replace(target.title, ""))) ||
			(tool?.inputSchema?.properties?.outputId &&
				!/\bpatch_os_(?:document|slides)$/.test(tool.name)))
	)
		return {
			stage: "edit_target_ambiguous",
			editTargetMatches: { title: target.title, matches: target.matches },
		};
	return null;
}

/**
 * Plan the concrete write call for a `propose_tool_write` route. Returns the
 * validated proposal (not executed), or `null` at any fail-soft gate: no model,
 * no provider, no write-capable tools, no/invalid Jev selection or generated arguments.
 * Every null path reports why through `onDecline` so the turn can persist the
 * reason (run metadata `kernelWriteProposalDeclined`) — fail-soft must never
 * mean fail-silent.
 */
export async function planKernelWriteProposal(args: {
	db: DbClient;
	env: WriteProposalEnv;
	organizationId: string;
	/** Attribution from the owning Home turn, reused by paid Jev selection. */
	gatewayContext?: KernelGatewayContext;
	onExecutionAttempts?: (attempts: readonly KernelExecutionAttempt[]) => void;
	route: KernelRouteDecision;
	/** Gateway selected from the owning turn’s org-scoped app capabilities. */
	workWriteGateway?: string | null;
	/** The initiating human (descopeUserId) — forwarded for connection scoping. */
	actingUserId?: string;
	/** The user's message — the source of the write's intent and arguments. */
	content?: string;
	/** Kernel LLM. Required for writes — there is no heuristic fallback. */
	model?: LanguageModel | null;
	/** Decline reporter — receives the fail-soft reason for run metadata. */
	onDecline?: (declined: KernelWriteProposalDeclined) => void;
	/** Stage marks inside the write window (turn stage timings). */
	onStage?: (stage: KernelWriteProposalStage) => void;
	/** Flat bound (ms) for the write pass. Defaults to the generous production
	 * constant; tests inject a tiny value. */
	timeoutMs?: number;
}): Promise<KernelWriteProposal | null> {
	const {
		db,
		env,
		organizationId,
		actingUserId,
		content,
		model,
		timeoutMs = WRITE_GENERATION_TIMEOUT_MS,
	} = args;
	const decline = (declined: KernelWriteProposalDeclined): null => {
		args.onDecline?.(declined);
		return null;
	};
	if (args.route.routeKind !== "propose_tool_write") return null;
	const route = correctWriteRoute(args.route, content ?? "");
	const appSlug = route.toolIntent?.appSlug?.trim();
	if (!appSlug || !model || !content?.trim()) {
		return decline({
			stage: "missing_inputs",
			detail: `appSlug=${Boolean(appSlug)} model=${Boolean(model)} content=${Boolean(content?.trim())}`,
		});
	}

	const isWorkCreate = route.toolIntent?.capability === "work_items.create";
	const canonicalDecline = (outcome: CanonicalLookupOutcome) =>
		decline({
			stage: "canonical_unavailable",
			canonicalLookup: {
				capability: "work_items.create",
				tool: "work.create_work_items",
				outcome,
			},
		});
	if (isWorkCreate && (!actingUserId || args.workWriteGateway !== appSlug))
		return canonicalDecline("unavailable");

	try {
		const provider = await resolveProviderApp(
			db,
			appSlug,
			organizationId,
			isWorkCreate,
		);
		if (!provider) {
			console.warn("[kernel.writeProposal] no provider app", { appSlug });
			return isWorkCreate
				? canonicalDecline("unavailable")
				: decline({ stage: "no_provider", detail: appSlug });
		}
		const host = buildMcpHost(provider.slug, env.MCP_URL ?? "");
		// The edit target is a D1 read independent of the MCP catalog calls.
		const editTargetPromise = readEditTargetOutput({
			db,
			organizationId,
			viewer: { userIds: actingUserId ? [actingUserId] : [] },
			texts: [content, route.rationale],
		});
		const capability = route.toolIntent?.capability ?? null;
		const canonical = canonicalWriteToolName(capability, content);
		const selection = await selectWriteTool({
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
			gatewayContext: args.gatewayContext,
			onExecutionAttempts: args.onExecutionAttempts,
			onStage: args.onStage,
		});
		const editTarget = await editTargetPromise;
		// Reported even when no tool was selected: that is often because the
		// output is missing, and this is the reason the person can act on.
		const targetProblem = editTargetProblem(
			editTarget,
			canonical,
			selection?.exactTool,
			content,
		);
		if (targetProblem) return decline(targetProblem);
		if (!selection) return null;
		const { exactTool, transport, documentDraft } = selection;
		if (exactTool?.authorized === false)
			return decline({
				stage: "validation_failed",
				detail: "Selected write access denied",
			});
		if (!exactTool?.inputSchema || !isWriteCapable(exactTool))
			return decline({
				stage: "validation_failed",
				detail: "Selected write schema is unavailable",
			});
		const addressProblem = exactTool._meta?.[TOOL_ADDRESS_PROBLEM_META];
		if (typeof addressProblem === "string")
			return decline({
				stage: "address_uncallable",
				detail: `${exactTool.name}: ${addressProblem}`,
			});
		args.onStage?.("writeSchemaReady");
		const target = editTarget.status === "found" ? editTarget : null;
		const call = await planWriteArguments({
			db,
			organizationId,
			actingUserId,
			route,
			content,
			model,
			timeoutMs,
			provider,
			capability,
			canonical,
			isWorkCreate,
			editTarget: target?.body ?? null,
			documentDraft,
			decline,
			gatewayContext: args.gatewayContext,
			exactTool,
			inputSchema: exactTool.inputSchema,
		});
		if (!call) return null;
		const {
			validated,
			additionalArgs,
			paramDefaults,
			workProjects,
			factoryPreview,
		} = call;
		let { reasoning } = call;
		args.onStage?.("writeArgumentsReady");
		if (canonical === "projects.create_factory") {
			const preview = await readFactoryPreview({
				env,
				host,
				organizationId,
				actingUserId,
				transport,
				validated,
				decline,
			});
			if (preview === null) return null;
			if (factoryPreview)
				return decline({
					stage: "factory_preview",
					preview,
				});
			reasoning = preview;
		}
		console.warn("[kernel.writeProposal] proposed", {
			slug: provider.slug,
			tool: validated.tool.name,
			argKeys: Object.keys(validated.args),
		});
		const destinationTitle = workCreateProjectName(
			workProjects,
			validated.args.projectId,
		);
		const declaredClass = wireDeclaredToolClass(validated.tool._meta);
		const connectionBinding =
			validated.tool._meta?.["com.tedix/homeConnectionBinding"];
		return {
			appSlug: provider.slug,
			toolName: validated.tool.name,
			args: validated.args,
			...(additionalArgs.length ? { additionalArgs } : {}),
			...(target && target.outputId === validated.args.outputId
				? { outputTitle: target.title }
				: {}),
			...(destinationTitle ? { destinationTitle } : {}),
			reasoning,
			riskTier: /^projects\.(?:create|pause|resume|archive)_factory$/.test(
				validated.tool.name,
			)
				? "high"
				: validated.riskTier,
			...(declaredClass ? { declaredClass } : {}),
			...(typeof connectionBinding === "string"
				? { connectionBinding: await sha256Hex(connectionBinding) }
				: {}),
			transport,
			editableFields: deriveApprovalEditableFields({
				inputSchema: validated.tool.inputSchema,
				declared: parseToolPolicyMetadata(validated.tool._meta)
					?.approvalEditableFields,
				// Tenant defaults and the inputs set above stay as proposed.
				pinned: [
					...Object.keys(paramDefaults ?? {}),
					...(canonical === "projects.create_factory" ? ["dryRun"] : []),
					...(capability === "factories.run"
						? ["idempotencyKey", "confirmDestructive", "reason", "runId"]
						: []),
				],
			}),
		};
	} catch (e) {
		console.warn("[kernel.writeProposal] threw", {
			exception: safeExceptionTopology(e),
		});
		// Call decline so turn-work.ts never falls back to the optimistic
		// "Confirm and I'll prepare it for approval" text when the planner threw
		// internally — the operator must see the honest "nothing was created" line.
		return decline({
			stage: "error",
			detail: "Write proposal planning failed",
		});
	}
}
