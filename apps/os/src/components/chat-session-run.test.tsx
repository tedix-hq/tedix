import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ChatSessionRun } from "./chat-session-run";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const ATTEMPT_ID = "44444444-4444-4444-8444-444444444444";
const loadAttempts = vi.hoisted(() => vi.fn());
const idle = vi.hoisted(() => () => ({
	queryKey: ["idle"],
	queryFn: () => new Promise<never>(() => {}),
}));

vi.mock("@/lib/os-query-options", () => ({ osQuery: {} }));
vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("@/lib/query-options/admin", () => ({
	userProfileQueryOptions: idle,
}));
vi.mock("@/lib/query-options/work", () => ({
	workItemAttemptsQueryOptions: () => ({
		queryKey: ["attempts"],
		queryFn: loadAttempts,
		retry: false,
	}),
	workItemDetailQueryOptions: idle,
	workItemListQueryOptions: idle,
	workItemReadinessQueryOptions: idle,
	workItemRunStepsQueryOptions: idle,
}));
vi.mock("@/components/work-item-run-section", () => ({
	WorkItemRunSection: ({ exactAttempt }: { exactAttempt: { id: string } }) => (
		<p>Run {exactAttempt.id}</p>
	),
}));

const session = {
	harness: "t3",
	id: "session-row",
	sessionKey: "abc",
	lastEventAt: "2026-12-16T12:00:00.000Z",
} as never;

it("shows skeleton rows while loading and a Retry that refetches the run", async () => {
	let fail: (error: Error) => void = () => {};
	loadAttempts.mockReset();
	loadAttempts.mockImplementationOnce(
		() => new Promise((_, reject) => (fail = reject)),
	);
	loadAttempts.mockResolvedValue({
		data: [
			{
				id: ATTEMPT_ID,
				externalSessionKey: "t3:abc",
				startedAt: "2026-12-16T11:00:00.000Z",
			},
		],
	});

	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<ChatSessionRun session={session} workItemId="work-1" />
			</QueryClientProvider>,
		);
	});
	expect(host.querySelector('[role="status"]')).not.toBeNull();
	expect(host.textContent).not.toContain("Looking up");

	await act(async () => {
		fail(new Error("boom"));
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	const retry = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Retry",
	);
	expect(retry).toBeDefined();

	await act(async () => {
		retry?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	expect(host.textContent).toContain(`Run ${ATTEMPT_ID}`);

	act(() => root.unmount());
	host.remove();
});
