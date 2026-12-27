import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { LearningImprovementProposal } from "@tedix/api-contract/schemas/learning-feedback";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ImprovementProposalRow } from "./improvement-proposal-row";

const { getSummary } = vi.hoisted(() => ({ getSummary: vi.fn() }));

vi.mock("@/lib/api", () => ({ osApi: { learningFeedback: { getSummary } } }));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("shows a failed measurement read and loads recurrence rates on Retry", async () => {
	getSummary
		.mockRejectedValueOnce(new Error("Measurement service unavailable"))
		.mockResolvedValueOnce({
			baseline: { measurementId: "baseline", recurrenceRate: 0.5 },
			followup: { measurementId: "followup", recurrenceRate: 0.25 },
			improved: true,
		});
	const proposal: LearningImprovementProposal = {
		id: "proposal",
		organizationId: "org",
		clientProposalId: "client-proposal",
		tediId: "tedi",
		scopeKind: "tedi",
		scopeId: "tedi",
		issueKey: "wrong-format",
		subjectKind: "skill",
		subjectId: "format-report",
		status: "ready_for_review",
		promotionRoute: "skill_workshop",
		recommendation: "Check the report format before submitting.",
		evidenceEventIds: [],
		attributionId: null,
		baselineMeasurementId: "baseline",
		followupMeasurementId: "followup",
		evaluationNote: null,
		reviewReason: null,
		proposedByType: "tedi",
		proposedById: "tedi",
		reviewedById: null,
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		reviewedAt: null,
	};
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("ul");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<ImprovementProposalRow proposal={proposal} canReview />
				</QueryClientProvider>,
			),
		);
		const retry = await vi.waitFor(async () => {
			await act(async () => {});
			const alert = host.querySelector('li [role="alert"]');
			expect(alert?.textContent).toContain("Measurement service unavailable");
			const button = alert?.querySelector("button");
			expect(button?.textContent).toBe("Try again");
			return button!;
		});

		await act(async () => retry.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(host.textContent).toContain("Recurrence went from 50% to 25%.");
			expect(host.querySelector('[role="alert"]')).toBeNull();
		});
	} finally {
		await act(async () => root.unmount());
		host.remove();
		client.clear();
	}
});
