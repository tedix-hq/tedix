import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { SharedFileView } from "./shared-file-view";

afterEach(() => vi.unstubAllGlobals());

it("shows the retry state for a 200 response with a null body and aborts on unmount", async () => {
	let signal: AbortSignal | undefined;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (_url: string, init: RequestInit) => {
			signal = init.signal ?? undefined;
			return new Response("null", { status: 200 });
		}),
	);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	await act(async () =>
		root.render(<SharedFileView sessionToken="token" outputId="output" />),
	);
	expect(container.textContent).toContain("This file could not be loaded");
	expect(container.textContent).toContain("Try again");
	await act(async () => root.unmount());
	expect(signal?.aborted).toBe(true);
	container.remove();
});
