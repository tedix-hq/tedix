import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { getSnapshot } = vi.hoisted(() => ({ getSnapshot: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: { analytics: { getTediObservabilitySnapshot: getSnapshot } },
}));

import { formatDateTime } from "@/lib/time";
import { TediHealth } from "./tedi-health";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("shows a read failure without reporting zero counts, then renders the retried snapshot", async () => {
	const tediId = "00000000-0000-4000-8000-000000000001";
	const traceTime = "2026-12-10T12:00:00.000Z";
	getSnapshot
		.mockRejectedValueOnce(new Error("Snapshot unavailable"))
		.mockImplementationOnce(({ to }: { to: string }) =>
			Promise.resolve({
				to,
				truncated: true,
				metrics: { invocations: 12, failedInvocations: 3 },
				traces: [
					{
						traceId: "trace-recent",
						lastAt: traceTime,
						eventCount: 6,
						invocationCount: 4,
						failureCount: 2,
					},
				],
			}),
		);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<TediHealth tediId={tediId} />
				</QueryClientProvider>,
			),
		);
		expect(host.querySelector('[data-slot="skeleton"]')).not.toBeNull();
		expect(host.textContent).not.toContain("Loading");
		await vi.waitFor(() => {
			expect(host.querySelector('[role="alert"]')?.textContent).toContain(
				"Health could not be loaded",
			);
		});
		expect(host.querySelector("dl")).toBeNull();

		const retry = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		expect(retry).toBeDefined();
		const mountTime = Date.parse(getSnapshot.mock.calls[0]?.[0].to);
		const now = vi.spyOn(Date, "now").mockReturnValue(mountTime + 5 * 60_000);
		await act(async () => retry?.click());
		now.mockRestore();

		await vi.waitFor(() => {
			expect(
				[...host.querySelectorAll("dd")].map((dd) => dd.textContent),
			).toEqual(["12", "3"]);
		});
		const input = getSnapshot.mock.calls[0]?.[0];
		expect(input.tediId).toBe(tediId);
		expect(Date.parse(input.to) - Date.parse(input.from)).toBe(86_400_000);
		const retried = getSnapshot.mock.calls[1]?.[0];
		expect(Date.parse(retried.to)).toBe(mountTime + 5 * 60_000);
		expect(Date.parse(retried.to) - Date.parse(retried.from)).toBe(86_400_000);
		expect(host.querySelector('[role="alert"]')).toBeNull();
		expect(host.textContent).toContain(
			"Showing only the latest records; older activity is not counted.",
		);
		const entry = host.querySelector("li");
		expect(entry?.firstElementChild?.textContent).toBe(
			formatDateTime(traceTime),
		);
		expect(entry?.firstElementChild?.textContent).not.toContain("trace-recent");
		expect(entry?.textContent).toContain("2 failures");
		const advanced = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Advanced: activity IDs",
		);
		expect(advanced?.getAttribute("aria-expanded")).toBe("false");
		expect(
			host.querySelector('button[aria-label="Copy activity ID"]'),
		).toBeNull();
		expect(host.querySelector("h3")?.textContent).toBe("Recent activity");
		expect(host.querySelector("li time")?.getAttribute("datetime")).toBe(
			traceTime,
		);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});
