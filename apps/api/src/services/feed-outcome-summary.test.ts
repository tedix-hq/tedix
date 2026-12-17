import { expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../rpc/orpc";
import { summarizeFeedOutcome } from "./feed-outcome-summary";
import { runDistillModel } from "./lesson-distiller";

vi.mock("./lesson-distiller", () => ({ runDistillModel: vi.fn() }));
vi.mock("./unrouted-model-egress", () => ({ organizationModelEnv: vi.fn() }));

it.each([
	["A second attempt to reach the supplier succeeded.", true],
	["The planning session confirmed the shipment of 12345678 units.", true],
	["The team confirmed the SHA checksum.", true],
	["attempt 3f9a2c1b failed", false],
	["Attempt: 3f9a2c1 failed.", false],
	["The session ses_example123 ended.", false],
	["The run t3:11111111-1111-1111-8111-111111111111 ended.", false],
	["The change 01234abc shipped.", false],
] as const)("filters the model summary %j", async (summary, accepted) => {
	vi.mocked(runDistillModel).mockResolvedValueOnce(summary);

	const result = await summarizeFeedOutcome({} as BaseContext, {
		organizationId: "org",
		title: "Reach the supplier",
		outcome: "succeeded",
		summary: "The supplier confirmed receipt.",
	});

	expect(result).toBe(accepted ? summary : null);
});
