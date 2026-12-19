// Build-time catalog source; the request path reads its generated snapshot.
import { getToolIdNamingViolation } from "@tedix/api-contract/schemas/tool-id-naming";
import { BROWSER_TOOLS } from "./aggregate-tedis-browser";
import { CAPABILITY_MAP_TOOLS } from "./aggregate-tedis-capabilities";
import { COLLABORATION_TOOLS } from "./aggregate-tedis-collaboration";
import { CONVERSATIONS_LIST_SCHEMA } from "./aggregate-tedis-collaboration-schemas";
import { EMAIL_TOOLS } from "./aggregate-tedis-email";
import { GOVERNANCE_TOOLS } from "./aggregate-tedis-governance";
import { HARNESS_TOOLS } from "./aggregate-tedis-harness";
import { KERNEL_RUNTIME_TOOLS } from "./aggregate-tedis-kernel-runtime";
import { MEMORY_TOOLS, RATIONALE_MUSCLE_TOOLS } from "./aggregate-tedis-memory";
import { MESSAGING_TOOLS } from "./aggregate-tedis-messaging";
import { PAYMENT_TOOLS } from "./aggregate-tedis-payments";
import { PROJECT_TOOLS } from "./aggregate-tedis-projects";
import { ROLE_TEMPLATE_TOOLS } from "./aggregate-tedis-role-templates";
import { READ_ONLY, type TediToolSpec } from "./aggregate-tedis-shared";
import { SKILL_WORKFLOW_TOOLS } from "./aggregate-tedis-skill-workflows";
import { SKILL_WORKFLOW_OUTPUT_SCHEMAS } from "./skill-workflow-output-schemas";
import { WORK_ITEM_TOOLS } from "./aggregate-tedis-work-items";
import { WORKSPACE_TOOLS } from "./aggregate-tedis-workspace";
import { COMPUTER_TOOLS } from "./aggregate-tedis-computer";

const FULL_TEDI_TOOLS: TediToolSpec[] = [
	{
		name: "list_conversations",
		remoteName: "conversations_list",
		description:
			"List cognitive-runtime conversations, including channel-backed and internal agent sessions.",
		inputSchema: CONVERSATIONS_LIST_SCHEMA,
		annotations: READ_ONLY,
	},
	{
		name: "get_conversation",
		remoteName: "conversation_get",
		description: "Get one cognitive-runtime conversation by session key.",
		inputSchema: {
			type: "object",
			properties: { session_key: { type: "string" } },
			required: ["session_key"],
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	...COLLABORATION_TOOLS.filter(
		(tool) => !["ask", "list_conversations"].includes(tool.name),
	),
	...SKILL_WORKFLOW_TOOLS,
	...CAPABILITY_MAP_TOOLS,
	...GOVERNANCE_TOOLS,
	...PROJECT_TOOLS,
	...ROLE_TEMPLATE_TOOLS,
	...WORKSPACE_TOOLS,
	...MESSAGING_TOOLS,
	...COMPUTER_TOOLS,
	...MEMORY_TOOLS,
	...BROWSER_TOOLS,
	...EMAIL_TOOLS,
	...WORK_ITEM_TOOLS,
	...HARNESS_TOOLS,
	...KERNEL_RUNTIME_TOOLS,
	...RATIONALE_MUSCLE_TOOLS,
	...PAYMENT_TOOLS,
];

export function validateCatalogTools(surface: string, tools: TediToolSpec[]) {
	const seen = new Set<string>();
	for (const { name } of tools) {
		const violation = getToolIdNamingViolation(name);
		if (violation)
			throw new Error(`Aggregate tedi catalog (${surface}): ${violation}`);
		if (seen.has(name))
			throw new Error(
				`Aggregate tedi catalog (${surface}): duplicate tool "${name}"`,
			);
		seen.add(name);
	}
	return tools;
}

export const aggregateTediCatalog = {
	full: validateCatalogTools("full", FULL_TEDI_TOOLS),
	collaboration: validateCatalogTools("collaboration", COLLABORATION_TOOLS),
	skills: validateCatalogTools("skills", SKILL_WORKFLOW_TOOLS),
	outputs: SKILL_WORKFLOW_OUTPUT_SCHEMAS,
};
