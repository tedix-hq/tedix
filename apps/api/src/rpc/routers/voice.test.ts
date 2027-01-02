vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: vi.fn().mockResolvedValue(null),
}));
import { createRouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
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

it("streams a screen plan for the signed-in member only, answers a busy model before the stream and ends the model call with the request", async () => {
	completion.mockReset();
	const input = {
		task: "fill the form",
		history: [],
		frame: "data:image/jpeg;base64,/9j/AA==",
		width: 200,
		height: 100,
		teach: false,
		steps: true,
	};
	const step = {
		routineEdit: true,
		text: "Name",
		action: "click",
		x: 40,
		y: 20,
		x2: 0,
		y2: 0,
	};
	const then = { routineEdit: true, text: "Ada", action: "type" };
	const event = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
	const reply = () =>
		new Response(
			event({
				type: "response.output_text.delta",
				delta: JSON.stringify({ step, then: [then] }),
			}) + event({ type: "response.completed" }),
			{ headers: { "content-type": "text/event-stream" } },
		);
	const context = {
		...makeContext(),
		apiKey: undefined,
		authType: "user",
		user: { sub: "member-1" },
		userRole: "owner",
	} as BaseContext;
	const handler = new RPCHandler({ voice: voiceContractRouter });
	const call = (context: BaseContext, signal?: AbortSignal) =>
		handler.handle(
			new Request("https://api.test/rpc/voice/streamMacStep", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ json: input }),
				signal,
			}),
			{ prefix: "/rpc", context },
		);
	const key = makeContext();
	key.apiKey!.scopes = ["tedis:write"];
	expect((await call(key)).response?.status).toBe(403);
	completion.mockResolvedValue(new Response(null, { status: 429 }));
	const busy = (await call(context)).response!;
	expect(busy.status).toBe(429);
	expect(await busy.json()).toMatchObject({
		json: { code: "TOO_MANY_REQUESTS" },
	});
	completion
		.mockReset()
		.mockResolvedValueOnce(new Response(null, { status: 429 }))
		.mockResolvedValue(reply());
	const stop = new AbortController();
	const logged = vi.spyOn(console, "log");
	const { response } = await call(context, stop.signal);
	expect(response?.headers.get("content-type")).toBe("text/event-stream");
	// What an installed Desktop app reads: `os-call.test.ts` parses this text.
	expect(await response?.text()).toBe(
		": \n\n" +
			`data: ${JSON.stringify({ json: { type: "step", step } })}\n\n` +
			`data: ${JSON.stringify({ json: { type: "then", step: then } })}\n\n` +
			"event: close\n\n",
	);
	expect(
		completion.mock.calls.map(([, sent]) => [sent.screenModel, sent.stream]),
	).toEqual([
		["gpt-6.1-terra", true],
		["gpt-6.3-astra", true],
	]);
	// One line of durations: nothing from the request or the reply.
	const timing = logged.mock.calls
		.map(([line]) => String(line))
		.filter((line) => line.includes("mac_plan_timing"));
	logged.mockRestore();
	expect(timing.map((line) => JSON.parse(line))).toEqual([
		{
			_tr: "mac_plan_timing",
			egressMs: expect.any(Number),
			modelHeadersMs: expect.any(Number),
			firstStepMs: expect.any(Number),
			totalMs: expect.any(Number),
		},
	]);
	const sent = completion.mock.calls[1]![1] as { signal: AbortSignal };
	expect(sent.signal.aborted).toBe(false);
	stop.abort();
	expect(sent.signal.aborted).toBe(true);
});

it("replays a model stream with drawings through the API into the action and drawings", async () => {
	const step = {
		routineEdit: true,
		text: "Click the pencil for segment 2.",
		exactText: false,
		action: "click",
		x: 1124,
		y: 269,
		x2: 0,
		y2: 0,
	};
	const drawings = [
		{
			kind: "box",
			id: "pencil",
			x: 1108,
			y: 255,
			x2: 1140,
			y2: 283,
			colour: null,
			width: null,
		},
		{
			kind: "label",
			id: "hint",
			x: 960,
			y: 262,
			text: "Edit segment 2",
			textStyle: null,
			colour: null,
			width: null,
		},
	];
	const text = JSON.stringify({ step, drawings });
	const event = (body: object) => `data: ${JSON.stringify(body)}\n\n`;
	// In parts that split records, as a model sends its reply.
	completion
		.mockReset()
		.mockResolvedValue(
			new Response(
				(text.match(/[\s\S]{1,11}/g) ?? [])
					.map((delta) => event({ type: "response.output_text.delta", delta }))
					.join("") + event({ type: "response.completed" }),
				{ headers: { "content-type": "text/event-stream" } },
			),
		);
	const context = {
		...makeContext(),
		apiKey: undefined,
		authType: "user",
		user: { sub: "member-1" },
		userRole: "owner",
	} as BaseContext;
	const records = await createRouterClient(voiceContractRouter, {
		context,
	}).streamMacStep({
		task: "show me where to change the second segment",
		frame: "data:image/jpeg;base64,/9j/AA==",
		width: 1280,
		height: 800,
		teach: true,
		drawings: true,
	});
	const seen = [];
	for await (const record of records) seen.push(record);
	expect(seen).toEqual([
		{ type: "step", step },
		...drawings.map((drawing) => ({ type: "drawing", drawing })),
	]);
});
