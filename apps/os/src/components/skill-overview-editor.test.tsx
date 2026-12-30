import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { skillAuthoringProcedures } from "@tedix/api-contract/contracts/cognitive-skills-authoring";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import {
	parseSkillFrontmatter,
	replaceSkillInstructionBody,
	skillInstructionBody,
} from "@tedix/api-contract/utils/skill-frontmatter";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import * as z from "zod";
import { SkillOverviewEditor } from "./skill-overview-editor";

const skills = vi.hoisted(() => ({ improve: vi.fn() }));

vi.mock("@/lib/api", () => ({ osApi: { skills } }));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: {
		skills: () => ["skills"],
		skillSchedules: () => ["skill-schedules"],
	},
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const initial: SkillEntry = {
	id: "draft-skill",
	organizationId: "example-org",
	title: "Draft skill",
	description: "Old instructions",
	content:
		'---\nname: "draft-skill"\ndescription: "Old instructions"\ncapabilities:\n  network: false\n---\n\nOld instructions',
	revision: 1,
	lifecycleState: "draft",
	paceLayer: "innovation",
	visibility: "org",
	successCount: 0,
	failureCount: 0,
};

function accepted(
	procedure: { "~orpc": { inputSchemas?: readonly unknown[] } },
	input: unknown,
) {
	return z.parse(procedure["~orpc"].inputSchemas?.[0] as z.ZodType, input);
}

function setValue(
	element: HTMLInputElement | HTMLTextAreaElement,
	value: string,
) {
	const prototype =
		element instanceof HTMLInputElement
			? HTMLInputElement.prototype
			: HTMLTextAreaElement.prototype;
	Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
		element,
		value,
	);
	element.dispatchEvent(new Event("input", { bubbles: true }));
}

it("saves plain name and instructions and shows them again without the file header", async () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const updated: SkillEntry = {
		...initial,
		title: "Event review",
		description: "Review the event.",
		revision: 2,
		content: replaceSkillInstructionBody(
			initial.content,
			"Review the event.",
			"Review the event.",
		),
	};
	skills.improve.mockImplementation(async (input: unknown) => {
		accepted(skillAuthoringProcedures.improve, input);
		return { entry: updated, warnings: [] };
	});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SkillOverviewEditor skill={initial} />
				</QueryClientProvider>,
			);
		});
		await act(async () => {
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "Edit")
				?.click();
		});
		let dialog = document.body.querySelector('[role="dialog"]')!;
		const name = dialog.querySelector("input")!;
		const instructions = dialog.querySelector("textarea")!;
		expect(instructions.value).toBe("Old instructions");
		expect(instructions.value).not.toContain("name:");

		await act(async () => {
			setValue(name, "Event review");
			setValue(instructions, "Review the event.");
		});
		await act(async () => dialog.querySelector("form")?.requestSubmit());
		await vi.waitFor(() => expect(skills.improve).toHaveBeenCalledOnce());
		expect(skills.improve).toHaveBeenCalledWith({
			id: initial.id,
			expectedRevision: 1,
			title: "Event review",
			content: updated.content,
			description: "Review the event.",
			revisionReasoning: "Edited the skill name and instructions on Overview.",
		});
		expect(parseSkillFrontmatter(updated.content)?.capabilities).toEqual({
			network: false,
		});
		expect(skillInstructionBody(updated.content)).toBe("Review the event.");

		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SkillOverviewEditor skill={updated} />
				</QueryClientProvider>,
			);
		});
		await act(async () => {
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "Edit")
				?.click();
		});
		dialog = document.body.querySelector('[role="dialog"]')!;
		expect(dialog.querySelector("input")?.value).toBe("Event review");
		expect(dialog.querySelector("textarea")?.value).toBe("Review the event.");
		expect(dialog.textContent).not.toContain("name:");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
