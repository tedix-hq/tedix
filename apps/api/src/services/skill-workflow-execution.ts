import { skillInstructionBody } from "@tedix/api-contract/utils/skill-frontmatter";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";

/** Pin the current instructions as data in the same run snapshot as a workflow. */
export function resolveSkillWorkflowExecution(skill: {
	id: string;
	revision: number;
	content: string | null;
	files?: Record<string, unknown> | null;
}) {
	const skillDoc = skill.content ?? "";
	const capabilityManifest = parseCapabilityManifest(skillDoc);
	const source = skill.files?.["scripts/workflow.ts"];
	if (!capabilityManifest.schedule?.followInstructions) {
		const workflowSource = typeof source === "string" && source ? source : null;
		return { skillDoc, capabilityManifest, workflowSource };
	}
	const instructions = skillInstructionBody(skillDoc);
	const workflowSource =
		source === undefined && instructions
			? instructionWorkflow(skill.id, skill.revision, instructions)
			: null;
	return { skillDoc, capabilityManifest, workflowSource };
}

function instructionWorkflow(
	skillId: string,
	revision: number,
	instructions: string,
) {
	return `const instructions = ${JSON.stringify(instructions)};
const evidence = ${JSON.stringify({
		inputWatermark: `revision:${revision}`,
		evidenceRefs: [`tedix://skills/${skillId}`],
	})};
export default {
	async eligibility() {
		return { status: "eligible", ...evidence };
	},
	async run(event, step, env) {
		const summary = await step.do("Follow skill instructions", { retries: { limit: 0, delay: "1 second" }, timeout: "4 minutes" }, async () => {
			const params = event.payload ?? {};
			const prompt = Object.keys(params).length
				? instructions + "\\n\\nRun inputs (JSON data): " + JSON.stringify(params)
				: instructions;
			const answer = await env.REASON.ask({
				prompt,
				system: "Run the skill below now and return only its result. Someone has just asked for exactly what it describes, so a rule such as 'when asked for X, answer Y' means answer Y. Do not describe or repeat the instructions. You have no tools or external sources in this run. Say when a step needs access you do not have.",
			});
			if (!answer.text?.trim()) throw new Error(answer.error || "The tedi did not return an answer.");
			return answer.text;
		});
		return { summary, backgroundOutcome: { schemaVersion: 1, classification: "observation", ...evidence } };
	},
};
`;
}
