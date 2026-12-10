import type {
	HarnessEvalRun,
	HarnessVersion,
} from "@tedix/api-contract/schemas/harness-version";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

const queries = vi.hoisted(() => ({
	compare: vi.fn(),
	summary: vi.fn(),
	promote: vi.fn(),
	role: { current: "member" as string },
}));
vi.mock("@/lib/api", () => ({
	osApi: { harness: { promoteHarnessVersion: queries.promote } },
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { role: queries.role.current } },
	}),
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: { harness: { key: () => ["harness"] } },
	harnessVersionsQueryOptions: vi.fn(),
	harnessEvalRunsQueryOptions: vi.fn(),
	harnessCompareQueryOptions: (tediId: string, id: string) => ({
		queryKey: ["compare", tediId, id],
		queryFn: () => queries.compare(tediId, id),
	}),
	harnessEvalSummaryQueryOptions: (tediId: string, id: string) => ({
		queryKey: ["summary", tediId, id],
		queryFn: () => queries.summary(tediId, id),
	}),
}));
import {
	filterRuns,
	filterVersions,
	describeAdvance,
	HarnessVersionRow,
} from "./harness-history";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const version = (
	id: string,
	createdAt: string,
	promotionStatus: HarnessVersion["promotionStatus"],
): HarnessVersion => ({
	id,
	tediId: "tedi-1",
	version: id,
	components: {},
	promotionStatus,
	createdAt,
});
const run = (
	id: string,
	createdAt: string,
	eligible: boolean,
): HarnessEvalRun => ({
	id,
	harnessVersionId: "v1",
	tediId: "tedi-1",
	lane: "validation",
	taskSetId: "set",
	total: 2,
	passed: eligible ? 2 : 1,
	failed: eligible ? 0 : 1,
	meanScore: 0.5,
	eligible,
	createdAt,
});

describe("harness history lists", () => {
	it("orders versions newest first and filters by promotion status", () => {
		const rows = [
			version("old", "2026-11-01T00:00:00.000Z", "active"),
			version("new", "2026-12-01T00:00:00.000Z", "proposed"),
			version("mid", "2026-11-15T00:00:00.000Z", "active"),
		];
		expect(filterVersions(rows, "all").map((v) => v.id)).toEqual([
			"new",
			"mid",
			"old",
		]);
		expect(filterVersions(rows, "active").map((v) => v.id)).toEqual([
			"mid",
			"old",
		]);
		expect(filterVersions(rows, "rejected")).toEqual([]);
	});

	it("orders eval runs newest first and filters by result", () => {
		const rows = [
			run("a", "2026-11-01T00:00:00.000Z", true),
			run("b", "2026-12-01T00:00:00.000Z", false),
		];
		expect(filterRuns(rows, "all").map((r) => r.id)).toEqual(["b", "a"]);
		expect(filterRuns(rows, "passed").map((r) => r.id)).toEqual(["a"]);
		expect(filterRuns(rows, "failed").map((r) => r.id)).toEqual(["b"]);
	});
});

describe("harness version comparison", () => {
	it("loads the diff and gate only after Compare with active is opened", async () => {
		queries.compare.mockResolvedValue({
			base: version("base", "2026-11-01T00:00:00.000Z", "active"),
			candidate: version("v2", "2026-12-01T00:00:00.000Z", "proposed"),
			componentDiffs: [
				{
					component: "prompt",
					base: "aaa",
					candidate: "bbb",
					status: "changed",
				},
			],
			changed: true,
		});
		queries.summary.mockResolvedValue({
			summary: {
				harnessVersionId: "v2",
				total: 3,
				passedCount: 2,
				failedCount: 1,
				latestScore: 0.5,
				latestCreatedAt: null,
				lanes: ["validation"],
				latestPassByLane: { validation: false },
			},
			gate: { eligible: false, reasons: ["Lane validation failed"] },
		});
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		await act(async () => {
			root.render(
				<QueryClientProvider
					client={
						new QueryClient({ defaultOptions: { queries: { retry: false } } })
					}
				>
					<HarnessVersionRow
						tediId="tedi-1"
						version={version("v2", "2026-12-01T00:00:00.000Z", "proposed")}
					/>
				</QueryClientProvider>,
			);
		});
		expect(queries.compare).not.toHaveBeenCalled();
		const button = container.querySelector("button");
		await act(async () => button?.click());
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(queries.compare).toHaveBeenCalledWith("tedi-1", "v2");
		expect(queries.summary).toHaveBeenCalledWith("tedi-1", "v2");
		expect(
			container.querySelector("[data-component-diff='prompt']")?.textContent,
		).toContain("aaa → bbb");
		expect(container.textContent).toContain("Not eligible");
		expect(container.textContent).toContain("Lane validation failed");
		await act(async () => root.unmount());
		container.remove();
	});
});

describe("advancing a harness version", () => {
	const mount = async (status: HarnessVersion["promotionStatus"]) => {
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		const client = new QueryClient();
		const invalidate = vi.spyOn(client, "invalidateQueries");
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<HarnessVersionRow
						tediId="tedi-1"
						version={version("v2", "2026-12-01T00:00:00.000Z", status)}
					/>
				</QueryClientProvider>,
			);
		});
		return { container, root, invalidate };
	};
	const click = async (container: HTMLElement, label: string) => {
		const button = [...container.querySelectorAll("button")].find(
			(b) => b.textContent?.trim() === label,
		);
		await act(async () => button?.click());
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	};

	it("offers no action to read-only members", async () => {
		queries.role.current = "member";
		const { container, root } = await mount("proposed");
		expect(container.querySelector("[data-slot='harness-advance']")).toBeNull();
		await act(async () => root.unmount());
		container.remove();
	});

	it("confirms, advances, refetches, and shows a refusal reason", async () => {
		queries.role.current = "admin";
		queries.promote.mockResolvedValue({
			decision: {
				nextStatus: "proposed",
				advanced: false,
				applied: false,
				harnessVersionId: "v2",
				reasons: ["Lane validation failed"],
			},
		});
		const { container, root, invalidate } = await mount("proposed");
		await click(container, "Advance one step");
		expect(queries.promote).not.toHaveBeenCalled();
		await click(container, "Advance");
		expect(queries.promote).toHaveBeenCalledWith({ harnessVersionId: "v2" });
		expect(invalidate).toHaveBeenCalled();
		expect(container.textContent).toContain(
			"Not advanced: Lane validation failed",
		);
		await act(async () => root.unmount());
		container.remove();
	});

	it("hides the action once a version is past the ladder", async () => {
		queries.role.current = "owner";
		const { container, root } = await mount("promoted");
		expect(container.querySelector("[data-slot='harness-advance']")).toBeNull();
		await act(async () => root.unmount());
		container.remove();
	});

	it("describes applied and missing decisions", () => {
		expect(
			describeAdvance({ applied: true, nextStatus: "canary", reasons: [] }),
		).toEqual({ ok: true, message: "Moved to Canary." });
		expect(describeAdvance(null).ok).toBe(false);
	});
});
