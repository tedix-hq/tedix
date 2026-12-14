import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SkillLowQualityReview } from "./skill-low-quality-review";

const api = vi.hoisted(() => ({ audit: vi.fn(), archive: vi.fn() }));

vi.mock("@/lib/api", () => ({ osApi: { skills: { archive: api.archive } } }));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: {
			organization: { id: "org-test" },
			authority: { role: "admin", permissions: ["tedis:update"] },
		},
	}),
}));
vi.mock("@/lib/os-query-options", () => ({
	osQueryKeys: { skills: () => ["skills"] },
}));
vi.mock("@/lib/query-options/skills", () => ({
	skillLowQualityQueryOptions: (limit: number, offset: number) => ({
		queryKey: ["skills", "audit", limit, offset],
		queryFn: () => api.audit(),
	}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("names dependents and only archives the unused skill, then refreshes the audit", async () => {
	const unused = {
		id: "unused",
		title: "Old inbox helper",
		reasons: [{ code: "ORPHANED_UNUSED", note: "No usage after 30 days." }],
	};
	const used = {
		id: "used",
		title: "Digest helper",
		reasons: [{ code: "WEAK_DESCRIPTION", note: "Description is too short." }],
		inUse: ["Weekly digest schedule", "Inbox review workflow"],
	};
	api.audit
		.mockResolvedValueOnce({
			candidates: [unused, used],
			total: 2,
			warnings: [],
		})
		.mockResolvedValue({ candidates: [used], total: 1, warnings: [] });
	api.archive.mockResolvedValue({ entry: { id: unused.id } });

	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SkillLowQualityReview organizationId="org-test" />
				</QueryClientProvider>,
			);
		});
		await vi.waitFor(() => {
			expect(container.textContent).toContain("Weekly digest schedule");
			expect(container.textContent).toContain("Inbox review workflow");
		});
		expect(container.textContent).toContain("No usage after 30 days.");
		expect(
			container.querySelector('button[aria-label="Archive Digest helper"]'),
		).toBeNull();
		const archive = container.querySelector<HTMLButtonElement>(
			'button[aria-label="Archive Old inbox helper"]',
		);
		expect(archive).not.toBeNull();
		await act(async () => archive?.click());
		await vi.waitFor(() => {
			expect(container.querySelector('a[href="/skills/unused"]')).toBeNull();
			expect(container.textContent).toContain("Archived Old inbox helper.");
		});
		expect(api.archive).toHaveBeenCalledExactlyOnceWith({ id: "unused" });
		expect(api.audit).toHaveBeenCalledTimes(2);
	} finally {
		act(() => root.unmount());
		container.remove();
		client.clear();
	}
});
