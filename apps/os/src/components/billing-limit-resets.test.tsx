import type { UsageResets } from "@tedix/api-contract/schemas/billing-credits";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { BillingLimitResets } from "./billing-limit-resets";

const { listUsageResets, useUsageReset, grantUsageReset, listOrganizations } =
	vi.hoisted(() => ({
		listUsageResets: vi.fn(),
		useUsageReset: vi.fn(),
		grantUsageReset: vi.fn(),
		listOrganizations: vi.fn(),
	}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock("@/lib/api", () => ({
	osApi: {
		billing: {
			listUsageResets,
			useUsageReset,
			grantUsageReset,
			getOverview: vi.fn(),
		},
		organizations: { list: listOrganizations },
	},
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
			expect(dialog.textContent).toContain("December 20, 2026");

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
			await until(() => useUsageReset.mock.calls.length > 0);
			expect(useUsageReset).toHaveBeenCalledTimes(1);
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});
});

describe("granting a limit reset", () => {
	it("gives the chosen organization one reset, also when the grant is sent again", async () => {
		// 101 organizations: the one to choose is only on the second page.
		const organizations = Array.from({ length: 101 }, (_, index) => ({
			id: `org-${index}`,
			name: index === 100 ? "Harbor Bakery" : `Company ${index}`,
			slug: index === 100 ? "harbor-bakery" : `company-${index}`,
		}));
		listOrganizations.mockImplementation(
			async ({ limit, offset }: { limit: number; offset: number }) => ({
				data: organizations.slice(offset, offset + limit),
				pagination: { limit, offset, total: 101, hasMore: offset === 0 },
			}),
		);
		listUsageResets.mockImplementation(
			async (input?: { organizationId?: string }) =>
				input?.organizationId ? { available: [], history: [] } : resets,
		);
		grantUsageReset
			.mockRejectedValueOnce(new Error("Connection lost"))
			.mockResolvedValue({ available: [], history: [] });
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={new QueryClient()}>
						<BillingLimitResets platformAdmin />
					</QueryClientProvider>,
				);
			});
			await act(async () => button("Grant reset", container).click());
			await until(() => !!document.querySelector('[role="dialog"]'));
			const dialog = document.querySelector('[role="dialog"]')!;
			const submit = () =>
				act(async () => {
					dialog
						.querySelector("form")!
						.dispatchEvent(
							new Event("submit", { bubbles: true, cancelable: true }),
						);
				});
			// Nothing is granted before an organization is chosen.
			await submit();
			expect(grantUsageReset).not.toHaveBeenCalled();

			await act(async () => button("Choose organization", dialog).click());
			const option = () =>
				[...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
					(candidate) =>
						candidate.textContent?.includes("Harbor Bakery (harbor-bakery)"),
				);
			await until(() => !!option());
			await act(async () => option()!.click());
			await until(
				() => !!dialog.textContent?.includes("No resets available there now."),
			);

			const input =
				dialog.querySelector<HTMLInputElement>('input[type="date"]')!;
			const setExpiry = (value: string) =>
				act(async () => {
					Object.getOwnPropertyDescriptor(
						HTMLInputElement.prototype,
						"value",
					)!.set!.call(input, value);
					input.dispatchEvent(new Event("input", { bubbles: true }));
				});
			const day = (offset: number) =>
				new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
			await setExpiry(day(-1));
			await submit();
			expect(grantUsageReset).not.toHaveBeenCalled();

			await setExpiry(day(0));
			await submit();
			await until(() => !!dialog.textContent?.includes("Connection lost"));
			await submit();
			await until(() => !document.querySelector('[role="dialog"]'));
			expect(grantUsageReset).toHaveBeenCalledTimes(2);
			const [first, second] = grantUsageReset.mock.calls.map(([sent]) => sent);
			expect(first).toMatchObject({
				organizationId: "org-100",
				expiresAt: `${day(0)}T23:59:59.000Z`,
				idempotencyKey: expect.stringMatching(/.{8,}/),
			});
			expect(second.idempotencyKey).toBe(first.idempotencyKey);
		} finally {
			act(() => root.unmount());
			container.remove();
		}
	});
});
