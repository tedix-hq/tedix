import { skillsContract } from "@tedix/api-contract/contracts/cognitive-skills";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import type {
	WebMcpToolDef,
	WebMcpToolExecuteOptions,
} from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import {
	executeArgs,
	type ResolveSkillsWebMcpDeps,
	type SkillsWebMcpDeps,
} from "@/components/skills-webmcp-tools-deps";
import { toWebMcpFailure } from "@/components/webmcp-execute";
import {
	contractInputSchema,
	deriveToolSchema,
} from "@/lib/webmcp/derive-schema";

const RUN_WORKFLOW_INPUT = contractInputSchema(skillsContract.runWorkflow);

// The tool requires an audit reason and a tedi slug. At execution time it
// resolves the slug to tediId and maps confirm to confirmDestructive.
function runSkillWorkflowSchema(
	currentSkillId?: string,
): Record<string, unknown> {
	return deriveToolSchema(RUN_WORKFLOW_INPUT, {
		pick: ["skillId", "reason", "params"],
		require: currentSkillId
			? ["reason", "tediSlug"]
			: ["skillId", "reason", "tediSlug"],
		override: {
			skillId: {
				description: currentSkillId
					? `Skill id to run. Defaults to the currently open skill (${currentSkillId}).`
					: "Skill id to run (see list_skills).",
			},
			reason: { description: "Audit reason recorded with the dispatch." },
			params: { description: "Input params for the automation." },
		},
		extra: {
			tediSlug: {
				type: "string",
				description:
					"Slug of the tedi (agent) that owns and executes this run.",
			},
			confirm: {
				type: "boolean",
				description:
					"Pass true to confirm running a destructive skill; omit otherwise.",
			},
		},
		additionalProperties: false,
	});
}

async function resolveTediBySlug(
	deps: SkillsWebMcpDeps,
	tediSlug: string,
	options?: WebMcpToolExecuteOptions,
): Promise<
	| { tedi: TediType }
	| { tedi?: undefined; error: ReturnType<typeof webMcpError> }
> {
	const { data } = await deps.listTedis(...executeArgs(options));
	const tedi = data.find((t) => t.slug === tediSlug);
	if (tedi) return { tedi };
	const slugs = data.map((t) => t.slug).join(", ");
	return {
		error: webMcpError(
			`Unknown tedi slug "${tediSlug}". Valid slugs: ${slugs || "(none — this organization has no live tedis)"}.`,
		),
	};
}

// Refresh failures must not look like dispatch failures and invite a retry.
function refreshSkillRuns(deps: SkillsWebMcpDeps): void {
	const report = (error: unknown) =>
		console.warn("[skills-webmcp] skill run history refresh failed", error);
	try {
		void Promise.resolve(deps.invalidateSkillRuns()).catch(report);
	} catch (error) {
		report(error);
	}
}

function runDeepLink(runId: string): string {
	return `/work/runs/${runId}`;
}

export function buildSkillRunTools(
	resolveDeps: ResolveSkillsWebMcpDeps,
	currentSkillId?: string,
): WebMcpToolDef[] {
	return [
		{
			name: "run_skill_workflow",
			annotations: { readOnlyHint: false, consequentialHint: true },
			description:
				"Run a saved skill automation when delegating its execution to the tedi named by tediSlug; follow the returned run link. Each call uses a fresh dispatch key, so inspect runs before retrying an uncertain dispatch; destructive skills may require confirm: true.",
			inputSchema: runSkillWorkflowSchema(currentSkillId),
			execute: async (args, executeOptions) => {
				try {
					const skillId =
						typeof args["skillId"] === "string" && args["skillId"] !== ""
							? args["skillId"]
							: currentSkillId;
					if (!skillId) {
						return webMcpError("skillId is required (see list_skills).");
					}
					const tediSlug = args["tediSlug"];
					if (typeof tediSlug !== "string" || tediSlug.trim() === "") {
						return webMcpError("tediSlug is required.");
					}
					const reason = args["reason"];
					if (
						typeof reason !== "string" ||
						reason.trim() === "" ||
						reason.length > 4000
					) {
						return webMcpError(
							"reason is required and must be 1-4000 characters.",
						);
					}
					const deps = await resolveDeps();
					const resolved = await resolveTediBySlug(
						deps,
						tediSlug,
						...executeArgs(executeOptions),
					);
					if (!resolved.tedi) return resolved.error;
					const output = await deps.runWorkflow(
						{
							skillId,
							tediId: resolved.tedi.id,
							reason,
							idempotencyKey: deps.randomUuid(),
							params:
								args["params"] &&
								typeof args["params"] === "object" &&
								!Array.isArray(args["params"])
									? (args["params"] as Record<string, unknown>)
									: undefined,
							confirmDestructive: args["confirm"] === true ? true : undefined,
						},
						...executeArgs(executeOptions),
					);
					refreshSkillRuns(deps);
					return webMcpResult(
						{
							runId: output.runId,
							status: output.status,
							deduplicated: output.deduplicated,
						},
						runDeepLink(output.runId),
					);
				} catch (error) {
					return toWebMcpFailure(error);
				}
			},
		},
		{
			name: "get_skill_run_status",
			annotations: { readOnlyHint: true, untrustedContentHint: true },
			description:
				"Get the current status of a skill automation run; the human can watch the run live at the deep link.",
			inputSchema: {
				type: "object",
				properties: {
					runId: {
						type: "string",
						description: "Run id returned by run_skill_workflow.",
					},
				},
				required: ["runId"],
				additionalProperties: false,
			},
			execute: async (args, executeOptions) => {
				try {
					const runId = args["runId"];
					if (typeof runId !== "string" || runId.trim() === "") {
						return webMcpError("runId is required.");
					}
					const deps = await resolveDeps();
					const run = await deps.runWorkflowStatus(
						{ runId },
						...executeArgs(executeOptions),
					);
					return webMcpResult(
						{
							runId: run.id,
							status: run.status,
							skillId: run.skillId,
							tediId: run.tediId,
							startedAt: run.startedAt ?? null,
							completedAt: run.completedAt ?? null,
							error: run.error ?? null,
						},
						runDeepLink(run.id),
					);
				} catch (error) {
					return toWebMcpFailure(error);
				}
			},
		},
	];
}
