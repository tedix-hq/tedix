import type {
	OsBlueprintStarterContent,
	OsBlueprintStarterSetup,
} from "@tedix/api-contract/schemas/os-blueprint-starter-content";
import type { OsDocumentBlock } from "@tedix/api-contract/schemas/os-output-document";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import type { InstantiateOsBlueprintParams } from "@tedix/db/queries/os-workspaces/instantiate";
import { createError, ErrorCodes } from "../orpc";
import { workspaceTaskIntentPrefix } from "@tedix/api-contract/utils/workspace-task-intent";

export function requireStarterSetup(
	content: OsBlueprintStarterContent | undefined,
	setup: OsBlueprintStarterSetup | undefined,
	revisionId: string,
) {
	if (
		Boolean(content) !== Boolean(setup) ||
		(setup && setup.revisionId !== revisionId)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Review the current template and enter a start date and buddy before creating the workspace.",
		);
}

export function starterDocumentBlocks(text: string): OsDocumentBlock[] {
	const blocks: OsDocumentBlock[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const item = /^\s*[-*] \[[ xX]\] (.*)$/.exec(line);
		if (item) {
			const last = blocks.at(-1);
			const checkbox = { text: item[1]!, checked: false };
			if (last?.type === "checklist" && last.items.length < 200)
				last.items.push(checkbox);
			else blocks.push({ type: "checklist", items: [checkbox] });
		} else {
			const heading = /^(#{1,4}) (.{1,2000})$/.exec(line);
			blocks.push(
				heading
					? { type: "heading", level: heading[1]!.length, text: heading[2]! }
					: { type: "paragraph", text: line },
			);
		}
	}
	return blocks;
}

export function buildBlueprintStarterRows(
	workspace: InstantiateOsBlueprintParams["workspace"],
	content: OsBlueprintStarterContent,
	setup: OsBlueprintStarterSetup,
): NonNullable<InstantiateOsBlueprintParams["provisioning"]> {
	const {
		id: workspaceId,
		organizationId,
		createdAt,
		updatedAt,
		createdById,
		createdByKind,
	} = workspace;
	const documents = [
		...content.documents,
		{
			title: "Onboarding setup",
			text: `Start date: ${setup.startDate}\nBuddy: ${setup.buddy}`,
		},
	];
	const pairs = documents.map(({ title, text }) => {
		const id = crypto.randomUUID();
		const revisionId = crypto.randomUUID();
		const creator = { organizationId, createdAt, createdById, createdByKind };
		return {
			output: {
				...creator,
				id,
				workspaceId,
				kind: "document" as const,
				title,
				updatedAt,
				currentRevisionId: revisionId,
			},
			revision: {
				...creator,
				id: revisionId,
				outputId: id,
				revision: 1,
				content: JSON.stringify(
					canonicalizeOutputContent({
						kind: "document",
						blocks: starterDocumentBlocks(text),
					}),
				),
				accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
			},
		};
	});
	return {
		projects: [],
		epics: [],
		relations: [],
		epicItems: [],
		projectLinks: [],
		schedules: [],
		outputs: pairs.map(({ output }) => output),
		outputRevisions: pairs.map(({ revision }) => revision),
		items: content.tasks.map((title) => {
			const id = crypto.randomUUID();
			return {
				id,
				orgId: organizationId,
				title,
				createdAt: createdAt!,
				updatedAt: updatedAt!,
				disposition: "proposed",
				workClass: "maintenance",
				admissionSpecRevision: crypto.randomUUID(),
				sourceIntentId: `${workspaceTaskIntentPrefix(workspaceId)}${id}`,
			};
		}),
	};
}
