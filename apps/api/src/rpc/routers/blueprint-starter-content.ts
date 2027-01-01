import {
	type OsBlueprintStarterContent,
	type OsBlueprintStarterSetup,
	type OsBlueprintStarterTask,
	starterTask,
} from "@tedix/api-contract/schemas/os-blueprint-starter-content";
import type { OsDocumentBlock } from "@tedix/api-contract/schemas/os-output-document";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import type { InstantiateOsBlueprintParams } from "@tedix/db/queries/os-workspaces/instantiate";
import { createError, ErrorCodes } from "../orpc";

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

/** Day 1 is the start date itself. */
function dayFrom(startDate: string, day: number): string {
	const date = new Date(`${startDate}T00:00:00.000Z`);
	date.setUTCDate(date.getUTCDate() + day - 1);
	return date.toISOString().slice(0, 10);
}

/** What the new teammate reads on the task: where to look and whom to ask. */
function starterTaskDescription(
	task: OsBlueprintStarterTask,
	buddy: string,
): string {
	const { link, ask = buddy } = starterTask(task);
	return [
		link && `Handbook: [Open the section](${link})`,
		`Ask ${ask} if you have questions.`,
		`No access to something this needs? Ask ${ask}. This list doesn't give access.`,
	]
		.filter(Boolean)
		.join("\n\n");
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
		items: content.tasks.map((task) => {
			const id = crypto.randomUUID();
			const { title, day } = starterTask(task);
			return {
				id,
				orgId: organizationId,
				title,
				description: starterTaskDescription(task, setup.buddy),
				dueDate: day ? dayFrom(setup.startDate, day) : undefined,
				...(setup.memberUserId && {
					accountableOwnerType: "user" as const,
					accountableOwnerId: setup.memberUserId,
					executorType: "human" as const,
					executorId: "human",
				}),
				createdAt: createdAt!,
				updatedAt: updatedAt!,
				disposition: "proposed",
				// As a task created by hand: the person doing it can hand it in.
				reviewPolicy: "none" as const,
				workClass: "maintenance",
				admissionSpecRevision: crypto.randomUUID(),
				workspaceId,
			};
		}),
	};
}
