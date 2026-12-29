import { afterEach, expect, it, vi } from "vite-plus/test";
import { readWorkspaceTedi } from "@tedix/db/queries/os-workspace-access/tedi";
import { type BaseContext, ErrorCodes } from "../rpc/orpc";
import { callSkillRuntime } from "./skill-runtime-client";

vi.mock("@tedix/db/queries/os-workspace-access/tedi", () => ({
	readWorkspaceTedi: vi.fn(),
}));

function contextWithFetcher(
	fetch: Fetcher["fetch"],
): Pick<BaseContext, "db" | "env"> {
	return {
		db: {} as BaseContext["db"],
		env: { SKILL_RUNTIME: { fetch } } as BaseContext["env"],
	};
}

afterEach(() => vi.restoreAllMocks());

it.each([true, false])(
	"refuses a paused tedi before dispatch (certification=%s)",
	async (certification) => {
		vi.mocked(readWorkspaceTedi).mockResolvedValue({
			status: "paused",
			scope: "organization",
			ownerUserId: null,
		});
		const fetch = vi.fn();
		await expect(
			callSkillRuntime(contextWithFetcher(fetch), "/run", {
				orgId: "org",
				tediId: "tedi",
				certification,
			}),
		).rejects.toMatchObject({
			code: ErrorCodes.CONFLICT,
			data: { reason: "tedi_paused" },
		});
		expect(fetch).not.toHaveBeenCalled();
	},
);

it("returns SERVICE_UNAVAILABLE when a hung fetcher ignores the timeout signal", async () => {
	const controller = new AbortController();
	const timeout = vi
		.spyOn(AbortSignal, "timeout")
		.mockReturnValue(controller.signal);
	const fetch = vi.fn(() => new Promise<Response>(() => {}));

	const result = callSkillRuntime(contextWithFetcher(fetch), "/status", {});
	expect(timeout).toHaveBeenCalledWith(30_000);
	expect(fetch).toHaveBeenCalledWith(
		"https://skill-runtime/status",
		expect.objectContaining({ signal: controller.signal }),
	);
	controller.abort();
	await expect(result).rejects.toMatchObject({
		code: ErrorCodes.SERVICE_UNAVAILABLE,
		message: "skill-runtime /status timed out",
	});
});

it("reports only the first 4 KiB of a large error body and cancels the stream", async () => {
	const prefix = "é".repeat(2048);
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			const bytes = new TextEncoder().encode(prefix + "discard".repeat(20_000));
			controller.enqueue(bytes.subarray(0, 3));
			controller.enqueue(bytes.subarray(3));
		},
		cancel,
	});
	const fetch = async () => new Response(body, { status: 502 });

	await expect(
		callSkillRuntime(contextWithFetcher(fetch), "/status", {}),
	).rejects.toMatchObject({
		code: ErrorCodes.BAD_GATEWAY,
		message: `skill-runtime /status failed (502): ${prefix}`,
	});
	expect(cancel).toHaveBeenCalledOnce();
});

it("applies the same deadline to a stalled error body", async () => {
	const controller = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
	const reading = Promise.withResolvers<void>();
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>(
		{ pull: () => reading.resolve(), cancel },
		{ highWaterMark: 0 },
	);
	const fetch = async () => new Response(body, { status: 502 });

	const result = callSkillRuntime(contextWithFetcher(fetch), "/status", {});
	await reading.promise;
	controller.abort();
	await expect(result).rejects.toMatchObject({
		code: ErrorCodes.SERVICE_UNAVAILABLE,
	});
	expect(cancel).toHaveBeenCalledOnce();
});

it("preserves structured runtime errors within the limit", async () => {
	const fetch = async () =>
		Response.json(
			{ error: "ALREADY_RUNNING", message: "Run already started" },
			{ status: 409 },
		);

	await expect(
		callSkillRuntime(contextWithFetcher(fetch), "/run", {}),
	).rejects.toMatchObject({
		code: ErrorCodes.CONFLICT,
		message: "ALREADY_RUNNING: Run already started",
	});
});
