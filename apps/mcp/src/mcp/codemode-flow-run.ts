import { type ToolJsonSchema } from "@tedix/api-contract/schemas/tools";
import {
	FlowWatchInputSchema,
	WATCH_CHECK_CALLABLES,
	normalizeFlowWatchInput,
} from "@tedix/api-contract/schemas/flow-watch";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { recordFrom } from "./codemode-ui-normalize";
import { jsonSchemaToInputSchema } from "./utils/schema";
import { plainRefusal } from "./codemode-flow-errors";
import {
	type FlowContext,
	type FlowToolDefinitions,
} from "./codemode-flow-context";
import { type FlowAuthoring } from "./codemode-flow-authoring";
import {
	SKILL_WORKFLOW_SURFACES,
	WATCH_CANCEL_TOOL,
	WATCH_START_TOOL,
} from "./codemode-flow-surfaces";

/** Completed runs of one flow-ephemeral draft before flow.status proposes promotion. */
const PROMOTION_RUN_THRESHOLD = 3;

export function buildFlowRunTools(
	ctx: FlowContext,
	authoring: FlowAuthoring,
): FlowToolDefinitions {
	const {
		namespaceGroups,
		assertAuthorized,
		registerWatchTask,
		call,
		resolveTediNamespace,
		resolveRunTool,
	} = ctx;
	const { recordDraft, resolveSavedFlow } = authoring;

	const workspaceContextFrom = (value: unknown) => {
		if (value === undefined) return [];
		if (!Array.isArray(value) || value.length > 32) {
			throw new Error(
				"flow.run workspaceContext must be an array of at most 32 references",
			);
		}
		return value.map((raw, index) => {
			const ref = recordFrom(raw);
			const kind = ref?.kind;
			const uri = typeof ref?.uri === "string" ? ref.uri.trim() : "";
			if (
				!ref ||
				!(
					["file", "resource", "output", "link", "structured"] as unknown[]
				).includes(kind) ||
				!uri ||
				uri.length > 2_000
			) {
				throw new Error(`flow.run workspaceContext[${index}] is invalid`);
			}
			return {
				kind,
				uri,
				...(typeof ref.revision === "string" && ref.revision.trim()
					? { revision: ref.revision.trim().slice(0, 300) }
					: {}),
				...(typeof ref.label === "string" && ref.label.trim()
					? { label: ref.label.trim().slice(0, 200) }
					: {}),
			};
		});
	};

	/**
	 * After a flow-ephemeral draft completes PROMOTION_RUN_THRESHOLD times,
	 * suggest asking org skill reviewers to promote it. Advice only: nothing is
	 * changed, and a failed history read never breaks a status poll.
	 */
	const promotionProposal = async (
		input: Record<string, unknown>,
		row: Record<string, unknown> | null,
	): Promise<Record<string, unknown> | null> => {
		const skillId = typeof row?.skillId === "string" ? row.skillId : "";
		if (!skillId || row?.status !== "completed") return null;
		try {
			const target = resolveRunTool(
				input,
				SKILL_WORKFLOW_SURFACES.history.tediTool,
			);
			const history = recordFrom(
				await call(target.namespace, target.tool, {
					skillId,
					skillTag: "flow-ephemeral",
					status: "completed",
					limit: PROMOTION_RUN_THRESHOLD,
					reconcile: false,
				}),
			);
			const runs = Array.isArray(history?.runs) ? history.runs : [];
			if (runs.length < PROMOTION_RUN_THRESHOLD) return null;
			return {
				propose: true,
				skillId,
				successfulRuns: runs.length,
				message: `This flow-ephemeral draft has completed ${runs.length} times. If you keep reusing it, call flow.promote({ skillId: "${skillId}" }) to ask the organization's owners to keep it as a skill. Otherwise it auto-archives after 14 unused days. Nothing was changed.`,
			};
		} catch {
			return null;
		}
	};

	return {
		run: {
			description:
				"Record an ephemeral draft skill automation (a scripts/workflow.ts file) from source and start it in ONE call — or rerun an existing one by passing skillId instead of source, or start a saved flow by passing only its name (params are checked against its inputs schema). The steps run in a durable Cloudflare Workflow off your context; only the bounded return value comes back. Returns { skillId, runId } immediately — poll flow.status later instead of waiting.",
			execute: async (rawInput: unknown) => {
				const input = recordFrom(rawInput) ?? {};
				const workspaceContext = workspaceContextFrom(input.workspaceContext);
				const source = typeof input.source === "string" ? input.source : "";
				let existingSkillId =
					typeof input.skillId === "string" && input.skillId.trim()
						? input.skillId.trim()
						: null;
				const savedName =
					!existingSkillId &&
					!source.trim() &&
					typeof input.name === "string" &&
					input.name.trim()
						? input.name.trim()
						: null;
				if (!existingSkillId && !source.trim() && !savedName) {
					throw new Error(
						"flow.run requires `source` (an automation module string — export default { async run(event, step, env) { ... } }), `skillId` to rerun an existing automation, or `name` to start a saved flow",
					);
				}
				const name =
					typeof input.name === "string" && input.name.trim()
						? input.name.trim().slice(0, 80)
						: "flow-ephemeral";
				const description =
					typeof input.description === "string" && input.description.trim()
						? input.description.trim()
						: "Ephemeral automation authored via flow.run.";
				const tediNs = resolveTediNamespace(
					input,
					SKILL_WORKFLOW_SURFACES.run.tediTool,
				);
				if (input.params !== undefined && !isRecord(input.params))
					throw new Error("flow.run params must be an object");
				let params = recordFrom(input.params) ?? {};
				// The CLI's --params certification flag explicitly requests the owner-only API mode.
				const certification = input.certification ?? params.certification;
				if (certification !== undefined && typeof certification !== "boolean")
					throw new Error("flow.run certification must be a boolean");
				if (certification && !existingSkillId && !savedName)
					throw new Error("Certification requires an existing skillId");
				if ("__tedixWorkspaceContext" in params) {
					throw new Error(
						"flow.run params.__tedixWorkspaceContext is reserved",
					);
				}
				if (savedName) {
					// Run admission still decides: a draft needs an owner's
					// certification run or activation before an ordinary run.
					assertAuthorized(tediNs, SKILL_WORKFLOW_SURFACES.run.tediTool);
					const saved = await resolveSavedFlow("flow.run", {
						name: savedName,
					});
					existingSkillId = saved.skillId;
					if (saved.inputs) {
						const { certification: _certification, ...runParams } = params;
						const checked = await jsonSchemaToInputSchema(
							saved.inputs as ToolJsonSchema,
							{ toolId: `flow ${saved.name}`, lenient: false },
						)["~standard"].validate(runParams);
						if (checked.issues)
							throw new Error(
								`flow.run params do not match the inputs of saved flow ${JSON.stringify(saved.name)}: ${checked.issues.map((issue) => issue.message).join("; ")}. Inputs: ${JSON.stringify(saved.inputs)}`,
							);
						params = {
							...(checked.value as Record<string, unknown>),
							...(certification === undefined ? {} : { certification }),
						};
					}
				}
				const runReason =
					typeof input.reason === "string" && input.reason.trim()
						? input.reason.trim()
						: savedName
							? `flow.run: saved flow "${name}"`
							: `flow.run: ephemeral automation "${name}"`;
				const pinnedParams =
					workspaceContext.length > 0
						? { ...params, __tedixWorkspaceContext: workspaceContext }
						: params;
				if (
					!existingSkillId &&
					!namespaceGroups.get("skills")?.fns.record_skills
				)
					throw new Error(
						"flow.run requires skills.record_skills on this gateway before a draft can be recorded",
					);
				assertAuthorized(tediNs, SKILL_WORKFLOW_SURFACES.run.tediTool);
				if (!existingSkillId) assertAuthorized("skills", "record_skills");
				const runnerSchema =
					namespaceGroups.get(tediNs)?.schemas[
						SKILL_WORKFLOW_SURFACES.run.tediTool
					]?.inputSchema;
				if (runnerSchema) {
					const checked = await jsonSchemaToInputSchema(
						runnerSchema as ToolJsonSchema,
						{ toolId: `${tediNs}.run_skill_workflow`, lenient: false },
					)["~standard"].validate({
						skillId: existingSkillId ?? "00000000-0000-4000-8000-000000000001",
						...(input.workItemId !== undefined
							? { workItemId: input.workItemId }
							: {}),
						params: pinnedParams,
						...(certification === true ? { certification: true } : {}),
						confirmDestructive: true,
						reason: runReason,
					});
					if (checked.issues)
						throw new Error(
							`flow.run runner arguments invalid: ${checked.issues.map((issue) => issue.message).join("; ")}`,
						);
				}
				const skillId =
					existingSkillId ??
					(
						await recordDraft("flow.run", input, {
							name,
							description,
							source,
							// The adoption cohort — same tag the CLI stamps, so gateway
							// and CLI usage are one queryable population.
							tag: "flow-ephemeral",
							note: [
								"Ephemeral flow.run automation: runs only when started, never on",
								"a schedule, auto-archives after 14 days unused.",
							],
						})
					).skillId;

				const started = await call(
					tediNs,
					SKILL_WORKFLOW_SURFACES.run.tediTool,
					{
						skillId,
						...(certification === true ? { certification: true } : {}),
						...(typeof input.workItemId === "string" && input.workItemId
							? { workItemId: input.workItemId }
							: {}),
						...(Object.keys(pinnedParams).length > 0
							? { params: pinnedParams }
							: {}),
						// Destructive-governed: stateless callers authorize explicitly.
						confirmDestructive: true,
						reason: runReason,
					},
				).catch((error: unknown) => {
					throw plainRefusal("flow.run", error);
				});
				const runId = isRecord(started)
					? ((started.runId ?? started.id) as string | undefined)
					: undefined;
				if (!runId) {
					throw new Error(
						`flow.run: the automation did not return a runId (skillId ${skillId})`,
					);
				}
				return {
					skillId,
					runId,
					status: "queued",
					tediSlug: tediNs,
					workItemId:
						typeof input.workItemId === "string" ? input.workItemId : null,
					workspaceContext,
				};
			},
		},
		status: {
			description:
				"Compact lifecycle poll for a flow run: { status, output, error, durationMs, skillId, skillRevision, workItemId }. Terminal: completed | failed | canceled.",
			execute: async (rawInput: unknown) => {
				const input = recordFrom(rawInput) ?? {};
				const runId = typeof input.runId === "string" ? input.runId : "";
				if (!runId) throw new Error("flow.status requires `runId`");
				const target = resolveRunTool(
					input,
					SKILL_WORKFLOW_SURFACES.status.tediTool,
				);
				const row = recordFrom(
					await call(target.namespace, target.tool, { runId }),
				);
				const promotion = await promotionProposal(input, row);
				// Same bounded projection the CLI uses: the run's own `result`
				// field must never eat the envelope, and a poll must stay small
				// by construction.
				return {
					status:
						typeof row?.status === "string"
							? row.status
							: typeof row?.state === "string"
								? row.state
								: null,
					skillId: typeof row?.skillId === "string" ? row.skillId : null,
					skillRevision:
						typeof row?.skillRevision === "number" ? row.skillRevision : null,
					workItemId:
						typeof row?.workItemId === "string" ? row.workItemId : null,
					output: row ? (row.result ?? row.output ?? null) : null,
					error: row ? (row.error ?? null) : null,
					durationMs:
						typeof row?.durationMs === "number"
							? row.durationMs
							: typeof row?.elapsedMs === "number"
								? row.elapsedMs
								: null,

					...(promotion ? { promotion } : {}),
				};
			},
		},
		inspect: {
			description:
				"Full evidence view of a flow run (steps, receipts, artifacts, warnings). Use on FAILURE, not per poll — it is deliberately heavy.",
			execute: async (rawInput: unknown) => {
				const input = recordFrom(rawInput) ?? {};
				const runId = typeof input.runId === "string" ? input.runId : "";
				if (!runId) throw new Error("flow.inspect requires `runId`");
				const tool = SKILL_WORKFLOW_SURFACES.inspect.tediTool;
				const tediNs =
					!input.tediSlug && namespaceGroups.get("skills")?.fns[tool]
						? "skills"
						: resolveTediNamespace(input, tool);
				return call(tediNs, tool, { runId });
			},
		},
		watch: {
			description:
				"Durable status watch: checks one Work Item's status every N seconds (>= 15 s) off your context until a JSON until rule matches, maxChecks (<= 100) is used or the deadline (<= 24 h) passes. Returns { runId } at once; read the outcome with flow.status.",
			execute: async (rawInput: unknown) => {
				const input = recordFrom(rawInput) ?? {};
				const { tediSlug: _tediSlug, reason, ...watchInput } = input;
				const callable = recordFrom(watchInput.check)?.callable;
				if (!(WATCH_CHECK_CALLABLES as readonly unknown[]).includes(callable))
					throw new Error(
						`flow.watch cannot run ${JSON.stringify(callable ?? null)}: the supported checks are ${WATCH_CHECK_CALLABLES.map((name) => `${name} (args { workItemId })`).join(", ")}`,
					);
				const parsed = FlowWatchInputSchema.safeParse(watchInput);
				if (!parsed.success)
					throw new Error(
						`flow.watch input invalid: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`,
					);
				// Same caps the server enforces, reported before anything starts.
				normalizeFlowWatchInput(parsed.data, new Date());
				const tediNs = resolveTediNamespace(input, WATCH_START_TOOL);
				assertAuthorized(tediNs, WATCH_START_TOOL);
				const started = recordFrom(
					await call(tediNs, WATCH_START_TOOL, {
						watch: parsed.data,
						...(typeof reason === "string" && reason.trim()
							? { reason: reason.trim().slice(0, 500) }
							: {}),
					}),
				);
				if (typeof started?.runId !== "string")
					throw new Error("flow.watch: the watch did not return a runId");
				const taskId = await registerWatchTask(started.runId);
				return {
					...started,
					tediSlug: tediNs,
					...(taskId ? { taskId } : {}),
				};
			},
		},
		cancel: {
			description:
				"Stop a flow run (a watch or a flow.run job) through cancel_skill_workflow.",
			execute: async (rawInput: unknown) => {
				const input = recordFrom(rawInput) ?? {};
				const runId = typeof input.runId === "string" ? input.runId : "";
				if (!runId) throw new Error("flow.cancel requires `runId`");
				const target = resolveRunTool(input, WATCH_CANCEL_TOOL);
				assertAuthorized(target.namespace, target.tool);
				return call(target.namespace, target.tool, {
					runId,
					// Destructive-governed: stateless callers authorize explicitly.
					confirmDestructive: true,
					reason:
						typeof input.reason === "string" && input.reason.trim()
							? input.reason.trim()
							: "flow.cancel: stop a flow run",
				});
			},
		},
	};
}
