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

const completion = vi.hoisted(() => vi.fn());
vi.mock("../../services/ledger-gateway-completion", () => ({
	fetchLedgerGatewayCompletion: completion,
}));
it("binds screen planning to the signed-in member and refuses API keys and remote image URLs", async () => {
	const input = {
		task: "read",
		history: [],
		frame: "data:image/jpeg;base64,/9j/AA==",
		width: 200,
		height: 100,
		teach: true,
	};
	const key = makeContext();
	key.apiKey!.scopes = ["tedis:write"];
	await expect(
		createRouterClient(voiceContractRouter, { context: key }).planMacStep(
			input,
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	const context = {
		...makeContext(),
		apiKey: undefined,
		authType: "user",
		user: { sub: "member-1" },
		userRole: "owner",
	} as BaseContext;
	const client = createRouterClient(voiceContractRouter, { context });
	await expect(
		client.planMacStep({ ...input, frame: "https://example.test/" }),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(completion).not.toHaveBeenCalled();
	completion
		.mockResolvedValueOnce(new Response(null, { status: 429 }))
		.mockResolvedValue(
			Response.json({
				output: [
					{ content: [{ type: "output_text", text: '{"action":"done"}' }] },
				],
			}),
		);
	await expect(client.planMacStep(input)).resolves.toEqual({
		step: '{"action":"done"}',
	});
	expect(completion.mock.calls.map(([, input]) => input.screenModel)).toEqual([
		"gpt-6.1-terra",
		"gpt-6.3-astra",
	]);
	completion.mockResolvedValue(new Response(null, { status: 429 }));
	await expect(client.planMacStep(input)).rejects.toMatchObject({
		code: "TOO_MANY_REQUESTS",
	});
	expect(completion).toHaveBeenCalledTimes(4);
	expect(completion).toHaveBeenCalledWith(
		context.env,
		expect.objectContaining({
			organizationId: "org-1",
			userId: "member-1",
			screen: input,
		}),
	);
});
