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

function TestRunLink({ children }: CardRunLinkProps) {
	return <span>{children}</span>;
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
