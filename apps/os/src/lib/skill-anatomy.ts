import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import type { SkillAnatomyStep } from "./skill-anatomy-step";
import { instructionSteps } from "./skill-instruction-steps";
import { WORKFLOW_SOURCE_PATH } from "./skill-workflow-source";
import { workflowSteps } from "./skill-workflow-steps";

/*
 * Workflow anatomy is a static reading of the saved revision. It never runs
 * anything: step call-sites come from `files["scripts/workflow.ts"]`, the
 * instruction outline comes from `content`, and recorded evidence is matched
 * afterwards by exact step name. Anything the source leaves to run time —
 * computed names, branches, helper functions called in a loop — is flagged
 * rather than smoothed over.
 */

export type SkillAnatomyInput = {
	name: string;
	required: boolean;
	type: string | null;
	description: string | null;
};

export type SkillAnatomy = {
	mode: "workflow" | "instructions";
	inputs: SkillAnatomyInput[];
	steps: SkillAnatomyStep[];
	/** Plain-English caveats that keep the reading honest. */
	notes: string[];
};

function schemaInputs(
	inputSchema: SkillEntry["inputSchema"],
): SkillAnatomyInput[] {
	if (!inputSchema || typeof inputSchema !== "object") return [];
	const properties = inputSchema["properties"];
	if (
		!properties ||
		typeof properties !== "object" ||
		Array.isArray(properties)
	)
		return [];
	const required = Array.isArray(inputSchema["required"])
		? new Set(
				(inputSchema["required"] as unknown[]).filter(
					(value): value is string => typeof value === "string",
				),
			)
		: new Set<string>();
	return Object.entries(properties as Record<string, unknown>).map(
		([name, value]) => {
			const schema =
				value && typeof value === "object" && !Array.isArray(value)
					? (value as Record<string, unknown>)
					: {};
			return {
				name,
				required: required.has(name),
				type:
					typeof schema["type"] === "string"
						? (schema["type"] as string)
						: null,
				description:
					typeof schema["description"] === "string"
						? (schema["description"] as string)
						: null,
			};
		},
	);
}

export function deriveSkillAnatomy(
	skill: Pick<SkillEntry, "content" | "files" | "inputSchema">,
): SkillAnatomy {
	const inputs = schemaInputs(skill.inputSchema);
	const source = skill.files?.[WORKFLOW_SOURCE_PATH];
	if (typeof source === "string" && source.trim().length > 0) {
		const { steps, foundDynamic } = workflowSteps(source, WORKFLOW_SOURCE_PATH);
		const notes: string[] = [
			"Read from the saved source — steps run in the order the code reaches them, which is not always top to bottom.",
		];
		if (steps.length === 0)
			notes.push(
				"No step calls were found in the saved source. The run still decides its own shape — recorded runs show what it actually did.",
			);
		if (foundDynamic)
			notes.push(
				"Steps tagged “named at run time” are named when the run executes, so one row can stand for many recorded steps. Where the code spells part of the name, … marks the part that changes; otherwise the row says what the step does.",
			);
		if (steps.some((step) => step.repeated))
			notes.push("Steps inside a loop can run once per iteration.");
		if (steps.some((step) => step.conditional))
			notes.push("Steps inside a branch only run when that branch is taken.");
		if (steps.some((step) => step.parallel))
			notes.push("Steps grouped under Promise.all can run at the same time.");
		notes.push(
			"A step declared inside a helper runs each time that helper is called.",
		);
		return { mode: "workflow", inputs, steps, notes };
	}
	const steps = instructionSteps(skill.content ?? "");
	const notes: string[] = [
		"This skill has no executable workflow — an assistant reads the instructions and follows them.",
	];
	if (steps.length === 0)
		notes.push(
			"The instructions declare no numbered steps or sections; the assistant decides its own sequence.",
		);
	return { mode: "instructions", inputs, steps, notes };
}
