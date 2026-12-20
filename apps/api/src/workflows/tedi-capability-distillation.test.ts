import type { DbClient } from "@tedix/db/client";
import {
	getTediLearnedCapabilities,
	upsertTediLearnedCapability,
} from "@tedix/db/queries/cognitive/learned-capabilities";
import { listTediSelectionCapabilityEvidence } from "@tedix/db/queries/harness-version/subjects";
import { listKernelRuntimeRunObjectiveSourcesByIds } from "@tedix/db/queries/kernel-run-reads";
import { listTediDisplayNamesByIds } from "@tedix/db/queries/tedi-roster";
import { expect, it, vi } from "vite-plus/test";
import { runDistillModel } from "../services/lesson-distiller";
import { distillTediCapabilities } from "./tedi-capability-distillation";

vi.mock("@tedix/db/queries/cognitive/learned-capabilities", () => ({
	getTediLearnedCapabilities: vi.fn(),
	upsertTediLearnedCapability: vi.fn(),
}));
vi.mock("@tedix/db/queries/harness-version/subjects", () => ({
	listTediSelectionCapabilityEvidence: vi.fn(),
}));
vi.mock("@tedix/db/queries/kernel-run-reads", () => ({
	listKernelRuntimeRunObjectiveSourcesByIds: vi.fn(),
}));
vi.mock("@tedix/db/queries/tedi-roster", () => ({
	listTediDisplayNamesByIds: vi.fn(),
}));
vi.mock("../services/lesson-distiller", () => ({ runDistillModel: vi.fn() }));
vi.mock("../services/unrouted-model-egress", () => ({
	organizationModelEnv: (env: CloudflareEnv) => env,
}));

it("distills graded objectives for the due tedi and skips a fresh profile", async () => {
	const env = {} as CloudflareEnv;
	const db = {} as DbClient;
	const organizationId = "org";
	vi.mocked(listTediSelectionCapabilityEvidence).mockResolvedValue([
		{
			tediId: "caller",
			passed: true,
			metadata: { delegatedTediId: "due", runId: "pass" },
		},
		{ tediId: "due", passed: false, metadata: { runId: "fail" } },
		{ tediId: "due", passed: true, metadata: null },
		...Array.from({ length: 3 }, () => ({
			tediId: "fresh",
			passed: true,
			metadata: { runId: "fresh-run" },
		})),
	]);
	vi.mocked(getTediLearnedCapabilities).mockResolvedValue(
		new Map([
			[
				"fresh",
				{
					tediId: "fresh",
					learnedDescription: "Recent profile.",
					evidenceCount: 3,
					updatedAt: new Date().toISOString(),
				},
			],
		]),
	);
	vi.mocked(listTediDisplayNamesByIds).mockResolvedValue([]);
	vi.mocked(listKernelRuntimeRunObjectiveSourcesByIds).mockResolvedValue([
		{
			id: "pass",
			metadata: {
				homeDelegation: { workOrder: { objective: "Review   invoices" } },
			},
			preview: "Ignored preview",
		},
		{ id: "fail", metadata: null, preview: "Import invoices" },
	]);
	vi.mocked(runDistillModel).mockResolvedValue(
		"```text\nReviews invoices.\nImports are unproven.\n```",
	);

	expect((await distillTediCapabilities(env, db, organizationId)).written).toBe(
		1,
	);
	expect(
		listKernelRuntimeRunObjectiveSourcesByIds,
	).toHaveBeenCalledExactlyOnceWith(db, {
		organizationId,
		ids: ["pass", "fail"],
	});
	expect(runDistillModel).toHaveBeenCalledExactlyOnceWith(
		env,
		[
			"Worker: due",
			"Track record: 2/3 delegated objectives passed in the last 30 days.",
			"Graded delegations (newest first):",
			"- PASS: Review invoices",
			"- FAIL: Import invoices",
		].join("\n"),
		expect.objectContaining({ surface: "capability-distill" }),
	);
	expect(upsertTediLearnedCapability).toHaveBeenCalledExactlyOnceWith(db, {
		organizationId,
		tediId: "due",
		learnedDescription: "Reviews invoices. Imports are unproven.",
		evidenceCount: 3,
		successRate: 2 / 3,
	});
});
