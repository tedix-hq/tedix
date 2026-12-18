vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: vi.fn().mockResolvedValue(null),
}));
import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const synthesizeSpeech = vi.hoisted(() => vi.fn());

vi.mock("@tedix/voice/tts", () => ({ synthesizeSpeech }));

import { VoiceCreditRefusal } from "../../services/voice-credit-pricing";
import { voiceContractRouter } from "./voice";

function makeContext(): BaseContext {
	return {
		apiKey: {
			id: "api-key-1",
			name: "test",
			organizationId: "org-1",
			scopes: ["tedis:read"],
		},
		authType: "apikey",
		db: {} as BaseContext["db"],
		env: {
			ENVIRONMENT: "test",
			TEDIX_BILLING_SETTLEMENT_MODE: "external",
		} as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: "org-1",
		rateLimiter: {} as RateLimit,
		url: new URL("https://api.test/rpc"),
	};
}

describe("voice.synthesizeSpokenReply", () => {
	beforeEach(() => {
		synthesizeSpeech.mockReset();
	});

	it("reports a credit refusal as forbidden with the canonical denial", async () => {
		synthesizeSpeech.mockRejectedValue(
			new VoiceCreditRefusal("monthly_credit_limit_reached"),
		);
		const client = createRouterClient(voiceContractRouter, {
			context: makeContext(),
		});
		await expect(
			client.synthesizeSpokenReply({
				subject: { type: "kernel" },
				text: "Hello kernel",
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message:
				"Inference blocked by billing policy: monthly_credit_limit_reached",
		});
	});
});
