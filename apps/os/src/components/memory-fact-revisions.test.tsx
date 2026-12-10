import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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
import { osApi } from "@/lib/api";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { MemoryFactRevisions } from "./memory-fact-revisions";

vi.mock("@/lib/api", () => ({
	osApi: {
		memoryGraph: { listRevisions: vi.fn(), rollbackRevision: vi.fn() },
		members: { listMembers: vi.fn() },
	},
}));
vi.mock("@/lib/tedi-permissions", () => ({
	useCanManageTedis: vi.fn(() => true),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { organization: { id: "org-1" } } }),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const FACT_ID = "fact-1";
const api = vi.mocked(osApi.memoryGraph);

const receipt = (
	n: number,
	review: "pending" | "approved" | "rejected",
	extra: { reviewedBy?: string; rolledBackFrom?: string } = {},
) => ({
	revisionId: `rev-${n}`,
	revision: n,
	hash: `h${n}`,
	writtenAt: `2026-12-0${n}T10:00:00.000Z`,
	review,
	...(extra.reviewedBy
		? {
				reviewedBy: extra.reviewedBy,
				reviewedAt: `2026-12-0${n}T11:00:00.000Z`,
			}
		: {}),
	...(extra.rolledBackFrom ? { rolledBackFrom: extra.rolledBackFrom } : {}),
	provenance: {},
});

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(useCanManageTedis).mockReturnValue(true);
	vi.mocked(osApi.members.listMembers).mockResolvedValue({
		data: [
			{
				descopeUserId: "u-ada",
				userId: null,
				name: "Ada Lovelace",
				email: "ada@example.com",
			},
		],
	} as never);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	client.clear();
	host.remove();
});

async function flush() {
	await act(async () => {
		for (let tick = 0; tick < 5; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

async function mount() {
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<MemoryFactRevisions factId={FACT_ID} />
			</QueryClientProvider>,
		),
	);
	await flush();
}

function button(label: string): HTMLButtonElement | undefined {
	return [...document.querySelectorAll("button")].find(
		(node) => node.textContent?.trim() === label,
	);
}

async function click(target: HTMLButtonElement | undefined) {
	expect(target).toBeDefined();
	await act(async () => target!.click());
	await flush();
}

const row = (n: number) =>
	host.querySelector<HTMLElement>(`li[aria-label="Revision ${n}"]`);

describe("MemoryFactRevisions", () => {
	it("lists revisions with review state, reviewer and restored-from link", async () => {
		api.listRevisions.mockResolvedValue({
			revisions: [
				receipt(3, "pending", { rolledBackFrom: "rev-1" }),
				receipt(2, "rejected", { reviewedBy: "u-ada" }),
				receipt(1, "approved", { reviewedBy: "u-ada" }),
			],
		});
		await mount();

		expect(api.listRevisions).toHaveBeenCalledWith(
			expect.objectContaining({ factId: FACT_ID }),
			expect.anything(),
		);
		expect(row(3)?.textContent).toContain("Current");
		expect(row(3)?.textContent).toContain("To review");
		expect(row(3)?.textContent).toContain("Restored from revision 1");
		expect(row(2)?.textContent).toContain("Rejected by Ada Lovelace");
		expect(row(1)?.textContent).toContain("Approved by Ada Lovelace");
		expect(button("Restore revision 3")).toBeUndefined();
	});

	it("restores the chosen revision after confirmation and shows it pending", async () => {
		let revisions = [
			receipt(2, "approved", { reviewedBy: "u-ada" }),
			receipt(1, "approved", { reviewedBy: "u-ada" }),
		];
		api.listRevisions.mockImplementation(async () => ({ revisions }));
		api.rollbackRevision.mockImplementationOnce(async () => {
			const restored = receipt(3, "pending", { rolledBackFrom: "rev-1" });
			revisions = [restored, ...revisions];
			return restored;
		});
		await mount();

		await click(button("Restore revision 1"));
		expect(api.rollbackRevision).not.toHaveBeenCalled();
		await click(button("Restore"));

		expect(api.rollbackRevision).toHaveBeenCalledWith({
			factId: FACT_ID,
			revisionId: "rev-1",
		});
		expect(row(3)?.textContent).toContain("To review");
		expect(row(3)?.textContent).toContain("Restored from revision 1");
	});

	it("shows no history for a fact that is not an organization fact", async () => {
		api.listRevisions.mockRejectedValue(
			Object.assign(new Error("Organization fact not found"), {
				code: "NOT_FOUND",
			}),
		);
		await mount();

		expect(host.textContent).toContain("No history for this fact");
		expect(host.textContent).not.toContain("unavailable");
	});
});
