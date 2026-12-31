import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SkillDetailSummary } from "./skill-detail-header";
import { SkillTable, type SkillListHandlers } from "./skill-table";

vi.mock("@/components/kumo/link-provider", () => ({
	OsRouterLink: ({
		params,
		search,
		to,
		...props
	}: ComponentProps<"a"> & {
		params: { skillId: string };
		search?: { run: boolean };
		to: string;
	}) => (
		<a
			{...props}
			href={`${to.replace("$skillId", params.skillId)}${search?.run ? "?run=true" : ""}`}
		/>
	),
}));

const skill = {
	id: "billing",
	title: "Billing",
	revision: 1,
	lifecycleState: "archived",
} as SkillEntry;

it("shows the skill's declaration in the desktop list, phone list, and detail panel", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const declared: SkillEntry = {
		...skill,
		id: "brief-check",
		title: "Brief check",
		declaresReadOnly: true,
		content:
			"---\ncapabilities:\n  expectedAnnotations:\n    readOnly: true\n---",
	};
	const undeclared: SkillEntry = { ...skill, content: "Review billing." };
	const handlers: SkillListHandlers = {
		canRun: false,
		catalogView: "reusable",
		executableIds: new Set(),
		executableResolved: false,
		tediNames: {},
		restoringId: null,
	};
	try {
		await act(async () =>
			root.render(
				<>
					<SkillTable
						entries={[declared, undeclared]}
						handlers={handlers}
						label="Skills"
						selectable={false}
					/>
					{[declared, undeclared].map((entry) => (
						<section key={entry.id} aria-label={entry.title}>
							<SkillDetailSummary
								skill={entry}
								owner={undefined}
								nextRun={undefined}
								pausedTediName={undefined}
							/>
						</section>
					))}
				</>,
			),
		);
		for (const container of ["tbody", 'ul[aria-label="Skills"]']) {
			const rows = host.querySelector(container);
			expect(
				rows?.querySelector('a[href="/skills/brief-check"]')?.closest("tr, li")
					?.textContent,
			).toContain("Skill declares no changes");
			expect(
				rows?.querySelector('a[href="/skills/billing"]')?.closest("tr, li")
					?.textContent,
			).not.toContain("Skill declares no changes");
		}
		expect(
			host.querySelector('section[aria-label="Brief check"]')?.textContent,
		).toContain("Skill declarationChanges nothing");
		expect(
			host.querySelector('section[aria-label="Billing"]')?.textContent,
		).not.toContain("Changes nothing");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

it.each(["tbody tr", 'ul[aria-label="Skills"] li'])(
	"keeps archived executable skills restorable and prevents running them in %s",
	async (rowSelector) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		const onRestore = vi.fn();
		const handlers: SkillListHandlers = {
			canRun: true,
			catalogView: "reusable",
			executableIds: new Set([skill.id]),
			executableResolved: true,
			tediNames: {},
			onRestore,
			restoringId: null,
		};
		try {
			await act(async () =>
				root.render(
					<SkillTable
						entries={[skill]}
						handlers={handlers}
						label="Skills"
						selectable={false}
					/>,
				),
			);
			const row = host.querySelector(rowSelector);
			expect(row?.textContent).toContain("Archived");
			expect(row?.textContent).toContain("Script · Shared with everyone");
			const actions = row!.querySelector<HTMLButtonElement>(
				'button[aria-label="Actions for Billing"]',
			)!;
			await act(async () => actions.click());

			const items = [
				...document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
			];
			expect(items.map((item) => item.textContent)).toEqual([
				"Open",
				"Restore",
			]);
			await act(async () =>
				items.find((item) => item.textContent === "Restore")!.click(),
			);
			expect(onRestore).toHaveBeenCalledWith(skill);
		} finally {
			await act(async () => root.unmount());
			host.remove();
			vi.unstubAllGlobals();
		}
	},
);
