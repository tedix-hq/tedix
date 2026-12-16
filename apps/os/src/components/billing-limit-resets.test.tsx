import type { UsageResets } from "@tedix/api-contract/schemas/billing-credits";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { BillingLimitResets } from "./billing-limit-resets";

const { listUsageResets, useUsageReset } = vi.hoisted(() => ({
	listUsageResets: vi.fn(),
	useUsageReset: vi.fn(),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("@/lib/api", () => ({
	osApi: { billing: { listUsageResets, useUsageReset, getOverview: vi.fn() } },
}));

const resets: UsageResets = {
	available: [
		{
			id: "reset-old",
			grantedAt: "2026-12-01T00:00:00.000Z",
			expiresAt: "2026-12-20T23:59:59.000Z",
			reason: null,
			usedAt: null,
			status: "available",
		},
		{
			id: "reset-new",
			grantedAt: "2026-12-10T00:00:00.000Z",
			expiresAt: "2027-01-31T23:59:59.000Z",
			reason: null,
			usedAt: null,
			status: "available",
		},
	],
	history: [],
};

async function until(check: () => boolean) {
	for (let i = 0; i < 50 && !check(); i++) {
		await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
	}
}

function button(label: string, within: ParentNode = document) {
	const match = [...within.querySelectorAll("button")].find(
		(candidate) => candidate.textContent === label,
	);
	if (!match) throw new Error(`No ${label} button`);
	return match;
}

describe("using a limit reset", () => {
	it("asks first, sends nothing on Cancel and uses the reset only after confirming", async () => {
		listUsageResets.mockResolvedValue(resets);
		useUsageReset.mockResolvedValue({
			resets: { available: resets.available.slice(1), history: [] },
		});
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={new QueryClient()}>
						<BillingLimitResets />
					</QueryClientProvider>,
				);
			});
			await until(() => !!container.textContent?.includes("Available (2)"));

			await act(async () => button("Use reset", container).click());
			await until(() => !!document.querySelector('[role="alertdialog"]'));
			const dialog = document.querySelector('[role="alertdialog"]')!;
			expect(dialog.textContent).toContain(
				"oldest reset, which expires December 20, 2026",
			);
			expect(dialog.textContent).toContain(
				"sets every tedi's and member's usage to 0",
			);
			expect(useUsageReset).not.toHaveBeenCalled();

			await act(async () => button("Cancel", dialog).click());
			await until(() => !document.querySelector('[role="alertdialog"]'));
			expect(useUsageReset).not.toHaveBeenCalled();
			expect(container.textContent).toContain("Available (2)");

			await act(async () => button("Use reset", container).click());
			await until(() => !!document.querySelector('[role="alertdialog"]'));
			await act(async () =>
				button(
					"Use reset",
					document.querySelector('[role="alertdialog"]')!,
				).click(),
			);
			await until(() => !!container.textContent?.includes("Reset used."));
			expect(useUsageReset).toHaveBeenCalledTimes(1);
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});
});
