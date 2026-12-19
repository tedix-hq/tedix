import { CreateFactoryResultSchema } from "@tedix/api-contract/schemas/factories";
import type { LanguageModel } from "ai";
import type { DbClient } from "@tedix/db/client";
import type { planDocumentCreate } from "./document-create-plan";
import {
	kernelSpanContext,
	type KernelGatewayContext,
} from "./gateway-attribution";
import {
	readOpenWorkRequests,
	renderOpenWorkRequests,
} from "./open-work-requests";
import type { KernelRouteDecision } from "./route-schema";
import { readWorkCreateProjects } from "./work-create-projects";
import { planWriteCall } from "./write-call-plan";
import { validateProposedCall } from "./write-call-validation";
import {
	codeModeExecutionParams,
	codeModeResultData,
	type KernelWriteTransport,
} from "./write-codemode";
import { normalizeOsSheetCellAddress } from "./write-edit-target";
import type {
	KernelWriteProposalDeclined,
	WriteProposalEnv,
} from "./write-proposal";
import {
	effectiveToolParamDefaults,
	mcpCall,
	readEarlierRequests,
} from "./write-proposal-catalog";
import { factoryDryRunReason } from "./write-proposal-declines";
import {
	CREATE_OUTPUT_TOOL,
	OUTPUT_EDIT_CAPABILITY_RE,
	renameThisConversationArgs,
} from "./write-tool-intent";
import type { McpTool, ToolParamDefaults } from "./write-tool-policy";

export async function planWriteArguments(args: {
	db: DbClient;
	organizationId: string;
	actingUserId?: string;
	gatewayContext?: KernelGatewayContext;
	route: KernelRouteDecision;
	content: string;
	model: LanguageModel;
	timeoutMs: number;
	provider: { slug: string; paramDefaults: ToolParamDefaults | null };
	capability: string | null;
	canonical: string | null;
	isWorkCreate: boolean;
	exactTool: McpTool;
	inputSchema: NonNullable<McpTool["inputSchema"]>;
	editTarget: string | null;
	documentDraft?: ReturnType<typeof planDocumentCreate>;
	decline: (declined: KernelWriteProposalDeclined) => null;
}) {
	const {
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
		exactTool,
		inputSchema,
		editTarget,
		documentDraft,
		decline,
	} = args;
	const paramDefaults = effectiveToolParamDefaults(
		exactTool.name,
		provider.slug,
		provider.paramDefaults,
	);
	// A tool that answers a Work request needs its requestId and version;
	// chat names the request by title, so hand the planner the open ones.
	const answersWorkRequest = Boolean(
		inputSchema.properties?.requestId &&
		inputSchema.properties?.expectedRequestVersion,
	);
	const openWorkRequests =
		answersWorkRequest && actingUserId
			? renderOpenWorkRequests(
					await readOpenWorkRequests(db, {
						organizationId,
						descopeUserId: actingUserId,
					}).catch(() => []),
				)
			: null;
	let argumentFailure = "Could not construct arguments for the selected tool";
	let invalidFields: string[] = [];
	const workProjects = isWorkCreate
		? await readWorkCreateProjects(db, { organizationId }).catch(() => null)
		: null;
	// A plain "rename this conversation to X" needs no model: the target is
	// the current conversation and the title is the request's own words.
	const renameArgs =
		canonical === "rename_conversation" &&
		inputSchema.properties?.conversationId &&
		inputSchema.properties?.title
			? renameThisConversationArgs(content, args.gatewayContext?.sessionKey)
			: null;
	const planned: {
		toolName: string;
		args: Record<string, unknown>;
		additionalArgs?: Record<string, unknown>[];
		reasoning: string | null;
	} | null = renameArgs
		? {
				toolName: exactTool.name,
				args: renameArgs,
				reasoning: "Rename the current conversation as asked.",
			}
		: await planWriteCall({
				conversationId: args.gatewayContext?.sessionKey,
				editTarget,
				// An output edit names its part (a card's row, a block) in the
				// router's rationale when the request itself only says "it".
				editReference:
					editTarget && capability && OUTPUT_EDIT_CAPABILITY_RE.test(capability)
						? route.rationale
						: null,
				openWorkRequests,
				workProjects,
				earlierRequests: isWorkCreate
					? await readEarlierRequests(
							db,
							organizationId,
							args.gatewayContext?.sessionKey,
							content,
						)
					: undefined,
				content: capability?.startsWith("factories.")
					? `${content}\n${route.rationale}`
					: content,
				capability: route.toolIntent?.capability ?? null,
				tools: [exactTool],
				model,
				paramDefaults,
				timeoutMs,
				span: kernelSpanContext({
					organizationId,
					source: "write_proposal",
				}),
				onFailure: (reason) => {
					argumentFailure = reason;
				},
				onInvalidFields: (fields) => {
					invalidFields = fields;
				},
				...(exactTool.name === CREATE_OUTPUT_TOOL ? { documentDraft } : {}),
			});
	if (!planned)
		return decline({
			stage: "planner_declined",
			detail: argumentFailure,
			...(invalidFields.length ? { invalidFields } : {}),
		});
	const factoryPreview =
		canonical === "projects.create_factory" &&
		(planned.args.dryRun === true ||
			/\bdryRun["']?\s*[:=]\s*true\b/.test(content));
	if (canonical === "projects.create_factory") {
		planned.args.dryRun = factoryPreview;
	}
	if (capability === "factories.run") {
		const cycleKey = `manual-${crypto.randomUUID()}`;
		delete planned.args.runId;
		planned.args.idempotencyKey = cycleKey;
		planned.args.confirmDestructive = true;
		planned.args.reason =
			"Operator-requested manual factory run, executed only after approval.";
		planned.args.params = {
			...((planned.args.params as Record<string, unknown>) ?? {}),
			cycleKey,
		};
	}
	const validated = validateProposedCall(
		{
			...planned,
			args: normalizeOsSheetCellAddress(content, exactTool.name, planned.args),
		},
		[exactTool],
		paramDefaults,
	);
	if (!validated) {
		console.warn("[kernel.writeProposal] pick failed validation", {
			slug: provider.slug,
			planned: planned.toolName,
		});
		return decline({
			stage: "validation_failed",
			detail: `${provider.slug} planned=${planned.toolName}`,
		});
	}
	const additionalArgs: Record<string, unknown>[] = [];
	for (const extra of planned.additionalArgs ?? []) {
		const checked = validateProposedCall(
			{ toolName: planned.toolName, args: extra },
			[exactTool],
			paramDefaults,
		);
		if (!checked)
			return decline({
				stage: "validation_failed",
				detail: `${provider.slug} planned=${planned.toolName} item=${additionalArgs.length + 2}`,
			});
		additionalArgs.push(checked.args);
	}
	return {
		reasoning: planned.reasoning,
		validated,
		additionalArgs,
		paramDefaults,
		workProjects,
		factoryPreview,
	};
}

export async function readFactoryPreview(input: {
	env: WriteProposalEnv;
	host: string;
	organizationId: string;
	actingUserId?: string;
	transport: KernelWriteTransport;
	validated: { tool: McpTool; args: Record<string, unknown> };
	decline: (declined: KernelWriteProposalDeclined) => null;
}): Promise<string | null> {
	const {
		env,
		host,
		organizationId,
		actingUserId,
		transport,
		validated,
		decline,
	} = input;
	const preview = await mcpCall(
		env,
		host,
		organizationId,
		"tools/call",
		transport === "codemode"
			? codeModeExecutionParams(validated.tool.name, {
					...validated.args,
					dryRun: true,
				})
			: {
					name: validated.tool.name,
					arguments: { ...validated.args, dryRun: true },
				},
		actingUserId,
	);
	if (!preview || (preview as { isError?: boolean }).isError) {
		const reason = factoryDryRunReason(preview);
		return decline({
			stage: "validation_failed",
			detail: "Factory dry run failed; no creation was proposed.",
			...(reason ? { reason } : {}),
		});
	}
	const parsed = CreateFactoryResultSchema.pick({
		dryRun: true,
		ownerTediName: true,
		projectKey: true,
		cron: true,
		output: true,
		warnings: true,
	}).safeParse(
		codeModeResultData(preview as Parameters<typeof codeModeResultData>[0]),
	);
	if (!parsed.success || !parsed.data.dryRun)
		return decline({
			stage: "validation_failed",
			detail: "Factory dry run did not return a valid preview.",
		});
	const plan = parsed.data;
	return [
		`Preview: owner ${plan.ownerTediName}; project ${plan.projectKey}; schedule ${plan.cron} UTC.`,
		plan.output
			? `Output: ${plan.output.title ?? plan.output.id} (${plan.output.kind}).`
			: "No document or sheet Output selected.",
		...plan.warnings.map((warning) => `Note: ${warning}`),
	].join("\n");
}
