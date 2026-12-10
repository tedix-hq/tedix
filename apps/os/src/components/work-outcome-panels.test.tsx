import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
	AttemptOutcomesPanel,
	VerificationOutcomesPanel,
	attemptStrip,
	verificationTotals,
} from "./work-outcome-panels";

type Answer = { isPending?: boolean; isError?: boolean; data?: unknown };
const answers = vi.hoisted(() => ({}) as Record<string, Answer>);

vi.mock("@tanstack/react-query", () => ({
	useQuery: (options: { key: string }) => ({
		isPending: false,
		isError: false,
		isFetching: false,
		refetch: vi.fn(),
		error: new Error("down"),
		...answers[options.key],
	}),
}));
vi.mock("@/lib/os-query-options", () => ({
	workVerificationOutcomesQueryOptions: () => ({ key: "verification" }),
	workAttemptOutcomesQueryOptions: () => ({ key: "attempts" }),
	workFailedAttemptsQueryOptions: () => ({ key: "failures" }),
}));
vi.mock("@/lib/work-refresh", () => ({ workRefreshOptions: {} }));

const window = {
	since: "2026-12-03T00:00:00.000Z",
	until: "2026-12-10T00:00:00.000Z",
};
const verificationRow = {
	completed: 10,
	reopened: 2,
	wouldBlock: 3,
	fixes: 0,
	incidents: 0,
};
const attemptRow = {
	succeeded: 8,
	failed: 2,
	rejected: 1,
	cancelled: 1,
	expired: 2,
};
const render = (node: React.ReactElement) =>
	new DOMParser().parseFromString(renderToStaticMarkup(node), "text/html");

beforeEach(() => {
	for (const key of Object.keys(answers)) delete answers[key];
});

it("sums verification and attempt rows into the displayed groups", () => {
	expect(
		verificationTotals([verificationRow, verificationRow] as never),
	).toEqual({ passed: 16, failed: 4, blocked: 6 });
	expect(attemptStrip([attemptRow] as never)).toEqual({
		succeeded: 8,
		failed: 3,
		abandoned: 3,
	});
});

it("shows loading, empty and failure states for both panels", () => {
	answers.verification = { isPending: true };
	answers.attempts = { isPending: true };
	answers.failures = { data: { data: [] } };
	expect(
		render(<VerificationOutcomesPanel window={window} />).querySelector(
			'[aria-label="Loading verification outcomes"]',
		),
	).not.toBeNull();
	expect(
		render(<AttemptOutcomesPanel window={window} />).querySelector(
			'[aria-label="Loading attempt outcomes"]',
		),
	).not.toBeNull();

	answers.verification = { data: { rows: [] } };
	answers.attempts = { data: { rows: [] } };
	expect(
		render(<VerificationOutcomesPanel window={window} />).body.textContent,
	).toContain("No verified Work in this window.");
	expect(
		render(<AttemptOutcomesPanel window={window} />).body.textContent,
	).toContain("No finished runs in this window.");

	answers.verification = { isError: true };
	answers.attempts = { isError: true };
	expect(
		render(<VerificationOutcomesPanel window={window} />).body.textContent,
	).toContain("Verification outcomes could not be loaded");
	expect(
		render(<AttemptOutcomesPanel window={window} />).body.textContent,
	).toContain("Attempt outcomes could not be loaded");
});

it("shows counts and links each recent failure to its Work item", () => {
	answers.verification = { data: { rows: [verificationRow] } };
	answers.attempts = { data: { rows: [attemptRow] } };
	answers.failures = {
		data: {
			data: [
				{
					attempt: { id: "a1", finishedAt: "2026-12-09T00:00:00.000Z" },
					workItem: { id: "work-1", title: "Fix the importer" },
				},
				{
					attempt: { id: "a2", finishedAt: "2026-11-01T00:00:00.000Z" },
					workItem: { id: "work-old", title: "Outside the window" },
				},
			],
		},
	};
	const verification = render(<VerificationOutcomesPanel window={window} />);
	const text = verification.body.textContent ?? "";
	expect(text).toContain("Passed8");
	expect(text).toContain("Failed2");
	expect(text).toContain("Blocked3");
	expect(
		verification.querySelector('a[href="/work/items/work-1"]')?.textContent,
	).toBe("Fix the importer");
	expect(
		verification.querySelector('a[href="/work/items/work-old"]'),
	).toBeNull();

	const attempts = render(<AttemptOutcomesPanel window={window} />);
	expect(attempts.body.textContent).toContain("Succeeded8");
	expect(attempts.body.textContent).toContain("Failed3");
	expect(attempts.body.textContent).toContain("Abandoned3");
});
