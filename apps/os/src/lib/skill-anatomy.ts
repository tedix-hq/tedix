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
			"Steps run in the order the code reaches them, which is not always top to bottom.",
		];
		if (steps.length === 0)
			notes.push(
				"No steps were found in the saved code. Each run decides what to do; open a run to see what it did.",
			);
		if (foundDynamic)
			notes.push(
				"A step tagged “named during the run” gets its name while the skill runs, so one row can stand for many steps in a run. Where the code spells part of the name, … marks the part that changes; otherwise the row says what the step does.",
			);
		if (steps.some((step) => step.repeated))
			notes.push("Steps tagged “repeats” can run more than once.");
		if (steps.some((step) => step.conditional))
			notes.push(
				"Steps tagged “only sometimes” run only when the code decides they are needed.",
			);
		if (steps.some((step) => step.parallel))
			notes.push("Steps tagged “at the same time” can run together.");
		notes.push(
			"A step written inside a helper runs each time the code uses that helper.",
		);
		return { mode: "workflow", inputs, steps, notes };
	}
	const steps = instructionSteps(skill.content ?? "");
	const notes: string[] = [
		"This skill has no code to run. An assistant reads the instructions and follows them.",
	];
	if (steps.length === 0)
		notes.push(
			"The instructions list no numbered steps or sections, so the assistant decides its own order.",
		);
	return { mode: "instructions", inputs, steps, notes };
}
