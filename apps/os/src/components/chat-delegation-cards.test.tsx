import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import type { CardRunLinkProps } from "./chat-cards";
import {
	type DelegationWork,
	DelegationSummaryRow,
	DelegationWorkCard,
	dedupeDelegations,
} from "./chat-delegation-cards";

vi.mock("@/lib/use-credit-share", () => ({ useCreditShare: () => null }));

function TestRunLink({ children, params, search }: CardRunLinkProps) {
	return (
		<span data-run={params.runId} data-branch={search?.branch}>
			{children}
		</span>
	);
}

it("shows the terminal child's outcome and proof instead of a duplicate active card", () => {
	const active: HomeRun = {
		id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		organizationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		conversationId: "home:workspace",
		childRunId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
		status: "running",
		createdAt: "2026-08-21T12:01:00.000Z",
	};
	const terminal: HomeRun = {
		...active,
		id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
		createdAt: "2026-08-21T12:00:00.000Z",
		metadata: {
			childRunStatus: "failed",
			childRunStopReason: "blocked",
			delegationProof: { verdict: " unverified ", note: " Approval needed " },
		},
	};
	const delegations: DelegationWork[] = dedupeDelegations([terminal, active]);
	expect(delegations.map(({ runId }) => runId)).toEqual([terminal.id]);

	const html = renderToStaticMarkup(
		<ul>
			{delegations.map((work) => (
				<DelegationWorkCard
					key={work.runId}
					work={work}
					tediName="Support"
					LinkComponent={TestRunLink}
				/>
			))}
			{delegations.map((work) => (
				<DelegationSummaryRow
					key={work.runId}
					work={work}
					tediName="Support"
					LinkComponent={TestRunLink}
				/>
			))}
		</ul>,
	);
	expect(html).toContain("Support needs you");
	expect(html.match(/title="Approval needed"/g)).toHaveLength(2);
});

const RUN = {
	id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	organizationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
	conversationId: "home:workspace",
	childRunId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
	createdAt: "2026-08-21T12:00:00.000Z",
	startedAt: "2026-08-21T12:00:00.000Z",
	completedAt: "2026-08-21T12:03:00.000Z",
} satisfies Partial<HomeRun>;

const blocker = {
	kind: "missing_repository",
	detail: "no repository is connected for this worker yet.",
};

it.each([
	["completed", { childRunBlocker: blocker }, "Support needs you", "Needs you"],
	[
		"completed",
		{ childRunStopReason: "blocked" },
		"Support needs you",
		"Needs you",
	],
	["failed", { childRunBlocker: blocker }, "Support needs you", "Needs you"],
	[
		"completed",
		{
			childRunStopReason: "step_ceiling",
			childRunStopDetail: "Stopped early: step limit reached",
			childRunPreview: "No output was produced. Stopped early.",
		},
		"Support was blocked",
		"Blocked",
	],
	[
		"completed",
		{ childTaskOutcome: "needs_follow_up" },
		"Support finished, but the task needs follow-up",
		"Needs follow-up",
	],
	[
		"completed",
		{ childTaskOutcome: "failed" },
		"Support finished without completing the task",
		"Task not done",
	],
	[
		"completed",
		{ delegationProof: { verdict: "unverified" } },
		"Support finished in 3m",
		"Completed",
	],
	["completed", {}, "Support finished in 3m", "Completed"],
	[
		"completed",
		{ childTaskOutcome: "succeeded" },
		"Support finished in 3m",
		"Completed",
	],
] as const)(
	"%s run with %j shows the same state in both layouts",
	(status, metadata, summary, chip) => {
		const [work] = dedupeDelegations([{ ...RUN, status, metadata }]);
		const props = {
			work: work!,
			tediName: "Support",
			LinkComponent: TestRunLink,
		};
		const compact = renderToStaticMarkup(<DelegationSummaryRow {...props} />);
		const expanded = renderToStaticMarkup(<DelegationWorkCard {...props} />);
		expect(compact).toContain(summary);
		expect(expanded).toContain(chip);
		const clean =
			Object.keys(metadata).length === 0 ||
			("childTaskOutcome" in metadata &&
				metadata.childTaskOutcome === "succeeded");
		for (const html of [compact, expanded]) {
			expect(html.includes("text-kumo-success")).toBe(clean);
			expect(html).toContain(
				`data-run="${RUN.id}" data-branch="${RUN.childRunId}"`,
			);
			if ("childRunBlocker" in metadata)
				expect(html).toContain(
					"No repository is connected for this worker yet.",
				);
			if ("childRunStopDetail" in metadata)
				expect(html).toContain("Stopped early: step limit reached");
		}
	},
);
