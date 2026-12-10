import { describe, expect, it, vi } from "vite-plus/test";
import { respondConfirmed } from "./respond-confirmed";

const input = {
	requestId: "950fdd5c-0000-4000-8000-000000000000",
	expectedRequestVersion: 3,
	body: "Reviewed: Records your review. Feedback: draft the email",
};
const fast = { checkAfterMs: 1, everyMs: 1, giveUpMs: 50 };

describe("respondConfirmed", () => {
	it("stops saving with a clear error when nothing was stored", async () => {
		const api = {
			respond: vi.fn(() => new Promise<never>(() => {})),
			get: vi.fn(async () => ({
				request: { version: 3 },
				responses: { data: [] },
			})),
		};
		await expect(respondConfirmed(api, input, fast)).rejects.toThrow(
			/may not have been saved/,
		);
	});
});
