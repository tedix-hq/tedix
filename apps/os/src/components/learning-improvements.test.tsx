import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
	LearningImprovementProposal,
	RecurringLearningIssue,
} from "@tedix/api-contract/schemas/learning-feedback";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	role: "owner" as string | null,
	analyzeRecurringIssues: vi.fn(),
	listImprovements: vi.fn(),
	getSummary: vi.fn(),
	reviewImprovement: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		learningFeedback: {
			analyzeRecurringIssues: mocks.analyzeRecurringIssues,
			listImprovements: mocks.listImprovements,
			getSummary: mocks.getSummary,
			reviewImprovement: mocks.reviewImprovement,
		},
	},
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { role: mocks.role } },
	}),
}));

import { LearningImprovements } from "./learning-improvements";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const TEDI_ID = "11111111-1111-4111-8111-111111111111";

const issue = (
	overrides: Partial<RecurringLearningIssue> = {},
): RecurringLearningIssue => ({
	issueKey: "report-tone",
	tediId: TEDI_ID,
	scopeKind: "tedi",
	scopeId: TEDI_ID,
	occurrenceCount: 5,
	negativeCount: 4,
	acceptedCount: 1,
	uniqueActorCount: 2,
	uniqueRunCount: 4,
	eventKinds: { edited: 3, undone: 1, accepted: 1 },
	evidenceEventIds: ["e1", "e2", "e3", "e4"],
	firstOccurredAt: "2026-11-01T09:00:00.000Z",
	lastOccurredAt: "2026-11-20T09:00:00.000Z",
	eligible: true,
	...overrides,
});

const proposal = (
	overrides: Partial<LearningImprovementProposal> = {},
): LearningImprovementProposal => ({
	id: "proposal-1",
	organizationId: "org-example",
	clientProposalId: "client-1",
	tediId: TEDI_ID,
	scopeKind: "tedi",
	scopeId: TEDI_ID,
	issueKey: "report-tone",
	subjectKind: "directive",
	subjectId: "prefer-plain-tone",
	status: "ready_for_review",
	promotionRoute: "directive_governance",
	recommendation: "Prefer a plain tone in weekly reports.",
	evidenceEventIds: ["e1", "e2", "e3"],
	attributionId: "attr-1",
	baselineMeasurementId: "m-base",
	followupMeasurementId: "m-follow",
	evaluationNote: null,
	reviewReason: null,
	proposedByType: "tedi",
	proposedById: TEDI_ID,
	reviewedById: null,
	createdAt: "2026-11-21T09:00:00.000Z",
	updatedAt: "2026-11-25T09:00:00.000Z",
	reviewedAt: null,
	...overrides,
});

const rate = (measurementId: string, recurrenceRate: number) => ({
	measurementId,
	attributionId: "attr-1",
	windowStart: "2026-11-01T00:00:00.000Z",
	windowEnd: "2026-11-08T00:00:00.000Z",
	opportunityCount: 10,
	recurrenceCount: Math.round(recurrenceRate * 10),
	successCount: 10 - Math.round(recurrenceRate * 10),
	recurrenceRate,
	successRate: 1 - recurrenceRate,
});

const cleanups: Array<() => void> = [];

function renderSection() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() => {
		root.render(
			<QueryClientProvider client={client}>
				<LearningImprovements tediId={TEDI_ID} />
			</QueryClientProvider>,
		);
	});
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
	});
	return container;
}

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	});
}

function typeReason(container: HTMLElement, value: string) {
	const textarea = container.querySelector("textarea");
	if (!textarea) throw new Error("reason field missing");
	const setter = Object.getOwnPropertyDescriptor(
		HTMLTextAreaElement.prototype,
		"value",
	)?.set;
	act(() => {
		setter?.call(textarea, value);
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function button(container: HTMLElement, label: string) {
	const match = [...container.querySelectorAll("button")].find(
		(candidate) => candidate.textContent?.trim() === label,
	);
	if (!match) throw new Error(`button ${label} missing`);
	return match;
}

beforeEach(() => {
	mocks.role = "owner";
	mocks.analyzeRecurringIssues.mockReset();
	mocks.listImprovements.mockReset();
	mocks.getSummary.mockReset();
	mocks.reviewImprovement.mockReset();
	mocks.analyzeRecurringIssues.mockResolvedValue({
		minimumOccurrences: 3,
		issues: [issue()],
	});
	mocks.listImprovements.mockResolvedValue({ proposals: [proposal()] });
	mocks.getSummary.mockResolvedValue({
		subjectKind: "directive",
		subjectId: "prefer-plain-tone",
		issueKey: "report-tone",
		attributionCount: 3,
		attributedEventCount: 3,
		eventKinds: { edited: 3 },
		baseline: rate("m-base", 0.4),
		followup: rate("m-follow", 0.1),
		recurrenceRateDelta: -0.3,
		improved: true,
	});
});

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

describe("LearningImprovements", () => {
	it("lists recurring problems and proposals with status and evaluation", async () => {
		const container = renderSection();
		await flush();
		expect(mocks.analyzeRecurringIssues).toHaveBeenCalledWith(
			{ tediId: TEDI_ID },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(mocks.listImprovements).toHaveBeenCalledWith(
			{ tediId: TEDI_ID },
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		const group = container.querySelector('[data-issue="report-tone"]');
		expect(group?.textContent).toContain("4 of 5 interactions went badly");
		expect(group?.textContent).toContain("1 proposal");
		const row = container.querySelector('[data-proposal="proposal-1"]');
		expect(row?.textContent).toContain("Ready for review");
		expect(row?.textContent).toContain("Directive: prefer-plain-tone");
		expect(row?.textContent).toContain(
			"Measured: the problem recurs less often since this change.",
		);
		expect(row?.textContent).toContain("Recurrence went from 40% to 10%.");
	});

	it("hides rates that do not belong to the proposal's measured pair", async () => {
		mocks.getSummary.mockResolvedValue({
			subjectKind: "directive",
			subjectId: "prefer-plain-tone",
			issueKey: "report-tone",
			attributionCount: 3,
			attributedEventCount: 3,
			eventKinds: {},
			baseline: rate("m-other", 0.5),
			followup: rate("m-follow", 0.1),
			recurrenceRateDelta: -0.4,
			improved: true,
		});
		const container = renderSection();
		await flush();
		expect(container.textContent).not.toContain("Recurrence went from");
	});

	it("lets an owner approve with a reason and shows the outcome", async () => {
		const reviewed = proposal({
			status: "approved_for_handoff",
			reviewReason: "Reports read better.",
			reviewedById: "user-owner",
			reviewedAt: new Date().toISOString(),
		});
		mocks.reviewImprovement.mockImplementation(async () => {
			mocks.listImprovements.mockResolvedValue({ proposals: [reviewed] });
			return {
				proposal: reviewed,
				requiresDownstreamCertificationAndPromotion: true,
			};
		});
		const container = renderSection();
		await flush();
		expect(button(container, "Approve").disabled).toBe(true);
		typeReason(container, "  Reports read better.  ");
		act(() => button(container, "Approve").click());
		await flush();
		expect(mocks.reviewImprovement).toHaveBeenCalledWith({
			proposalId: "proposal-1",
			decision: "approve",
			reason: "Reports read better.",
		});
		const row = container.querySelector('[data-proposal="proposal-1"]');
		expect(row?.getAttribute("data-status")).toBe("approved_for_handoff");
		expect(row?.textContent).toContain(
			"It still goes through directive review before it takes effect.",
		);
		expect(row?.textContent).toContain("Reason: Reports read better.");
		expect(row?.querySelector("textarea")).toBeNull();
	});

	it("allows rejection but not approval before measurement shows it helped", async () => {
		mocks.listImprovements.mockResolvedValue({
			proposals: [
				proposal({
					status: "proposed",
					baselineMeasurementId: null,
					followupMeasurementId: null,
				}),
			],
		});
		mocks.reviewImprovement.mockResolvedValue({
			proposal: proposal({ status: "rejected" }),
			requiresDownstreamCertificationAndPromotion: false,
		});
		const container = renderSection();
		await flush();
		expect(mocks.getSummary).not.toHaveBeenCalled();
		expect(container.textContent).toContain("Not measured yet.");
		typeReason(container, "Not the real cause.");
		expect(button(container, "Approve").disabled).toBe(true);
		act(() => button(container, "Reject").click());
		await flush();
		expect(mocks.reviewImprovement).toHaveBeenCalledWith({
			proposalId: "proposal-1",
			decision: "reject",
			reason: "Not the real cause.",
		});
	});

	it("states a refused review instead of a generic failure", async () => {
		mocks.reviewImprovement.mockRejectedValue(
			Object.assign(new Error("A signed-in human operator must review"), {
				code: "FORBIDDEN",
			}),
		);
		const container = renderSection();
		await flush();
		typeReason(container, "Looks right.");
		act(() => button(container, "Approve").click());
		await flush();
		expect(
			container.querySelector('[data-slot="review-error"]')?.textContent,
		).toContain("Only a signed-in owner or admin can review proposals.");
		expect(
			container
				.querySelector('[data-proposal="proposal-1"]')
				?.getAttribute("data-status"),
		).toBe("ready_for_review");
	});

	it("is read-only for members", async () => {
		mocks.role = "member";
		const container = renderSection();
		await flush();
		expect(container.querySelector("textarea")).toBeNull();
		expect(container.querySelectorAll("button")).toHaveLength(0);
		expect(container.textContent).toContain(
			"Only owners and admins can approve or reject proposals.",
		);
	});

	it("shows one empty state when there is nothing to review", async () => {
		mocks.analyzeRecurringIssues.mockResolvedValue({
			minimumOccurrences: 3,
			issues: [],
		});
		mocks.listImprovements.mockResolvedValue({ proposals: [] });
		const container = renderSection();
		await flush();
		expect(container.textContent).toContain("No recurring problems yet");
		expect(container.textContent).not.toContain("Proposed changes");
	});
});
