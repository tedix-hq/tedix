import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { skillAuthoringProcedures } from "@tedix/api-contract/contracts/cognitive-skills-authoring";
import { skillCatalogProcedures } from "@tedix/api-contract/contracts/cognitive-skills-catalog";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import * as z from "zod";
import { SkillDuplicateDialog } from "./skill-duplicate-dialog";

const skills = vi.hoisted(() => ({
	get: vi.fn(),
	listByOrg: vi.fn(),
	validate: vi.fn(),
	record: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ osApi: { skills } }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const source: SkillEntry = {
	id: "source",
	organizationId: "example-org",
	tediId: "example-tedi",
	title: "Sort notes",
	content: "Sort the notes.",
	files: { "SKILL.md": "Sort the notes.", "references/a.md": "A" },
	inputSchema: { type: "object" },
	revision: 3,
	lifecycleState: "active",
	paceLayer: "innovation",
	visibility: "private",
	successCount: 0,
	failureCount: 0,
};

/** Refuses what the API refuses, such as unknown fields or a limit of 500. */
function accepted(
	procedure: { "~orpc": { inputSchemas?: readonly unknown[] } },
	input: unknown,
) {
	return z.parse(procedure["~orpc"].inputSchemas?.[0] as z.ZodType, input);
}

it("copies a skill with inputs and an owner, and refuses a name on a later page", async () => {
	skills.get.mockResolvedValue({ entry: source });
	skills.listByOrg.mockImplementation(async (input: { offset: number }) => {
		accepted(skillCatalogProcedures.listByOrg, input);
		const title = input.offset === 0 ? "Sort notes" : "Sort notes copy";
		return { entries: [{ ...source, id: title, title }], total: 201 };
	});
	skills.validate.mockImplementation(async (input: unknown) => {
		accepted(skillAuthoringProcedures.validate, input);
		return { valid: true, errors: [], warnings: [] };
	});
	skills.record.mockImplementation(async (input: unknown) => {
		accepted(skillAuthoringProcedures.record, input);
		return { entry: { ...source, id: "copy" } };
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const onClose = vi.fn();
	const submit = () =>
		[...document.querySelectorAll("button")].find(
			(button) => button.textContent === "Duplicate",
		)!;
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SkillDuplicateDialog
						skillId={source.id}
						sourceTitle={source.title}
						onClose={onClose}
					/>
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() =>
			expect(document.body.textContent).toContain(
				"Another skill is already called Sort notes copy.",
			),
		);
		expect(submit().disabled).toBe(true);

		const name = document.querySelector<HTMLInputElement>(
			"#skill-duplicate-name",
		)!;
		await act(async () => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(name, "Sort more notes");
			name.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await vi.waitFor(() => expect(submit().disabled).toBe(false));
		await act(async () => submit().click());
		await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(skills.record).toHaveBeenCalledWith(
			expect.objectContaining({
				title: "Sort more notes",
				files: { "references/a.md": "A" },
				inputSchema: source.inputSchema,
				tediId: source.tediId,
				visibility: "private",
				lifecycleState: "draft",
			}),
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
