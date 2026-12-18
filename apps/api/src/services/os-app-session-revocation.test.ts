import { afterEach, expect, it, vi } from "vite-plus/test";
import { cutWorkspaceAppSessions } from "./os-app-session-revocation";

const input = {
	organizationId: "org-test",
	workspaceId: "workspace-test",
	principalIds: ["user-test"],
};

afterEach(() => vi.restoreAllMocks());

it("returns a failed cut and warns when the host hangs past the deadline", async () => {
	const controller = new AbortController();
	const timeout = vi
		.spyOn(AbortSignal, "timeout")
		.mockReturnValue(controller.signal);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const fetch = vi.fn(() => new Promise<Response>(() => {}));

	const result = cutWorkspaceAppSessions({ TEDI_SERVICE: { fetch } }, input);
	expect(timeout).toHaveBeenCalledWith(5_000);
	expect(fetch).toHaveBeenCalledOnce();
	controller.abort(new DOMException("Host timed out", "TimeoutError"));

	await expect(result).resolves.toEqual({ cut: false });
	expect(warn).toHaveBeenCalledWith(
		"os_app_session_cut_failed",
		expect.objectContaining({ workspaceId: input.workspaceId, principals: 1 }),
	);
});

it.each([200, 503])(
	"cancels the unused body of a %i response",
	async (status) => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const cancel = vi.fn(() => new Promise<void>(() => {}));
		const body = new ReadableStream({ cancel });
		const fetch = async () => new Response(body, { status });

		await expect(
			cutWorkspaceAppSessions({ TEDI_SERVICE: { fetch } }, input),
		).resolves.toEqual({ cut: status === 200 });
		expect(cancel).toHaveBeenCalledOnce();
	},
);
