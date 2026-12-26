import { afterEach, expect, it, vi } from "vite-plus/test";
import { osToastManager } from "@/components/kumo/toast";
import { installOsVersionNotice } from "./os-version-notice";

let cleanup: (() => void) | undefined;
afterEach(() => {
	cleanup?.();
	document.body.replaceChildren();
	window.sessionStorage.clear();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("leaves the page alone when an early load fails, and asks before Reload drops a draft", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => Response.json({ sha: "b".repeat(40) })),
	);
	const add = vi.spyOn(osToastManager, "add");
	const reload = vi
		.spyOn(window.location, "reload")
		.mockImplementation(() => {});
	cleanup = installOsVersionNotice();
	window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
	await vi.waitFor(() => expect(add).toHaveBeenCalledOnce());
	expect(reload).not.toHaveBeenCalled();
	const input = document.createElement("textarea");
	input.value = "draft";
	document.body.append(input);
	const click = {} as React.MouseEvent<HTMLButtonElement>;
	add.mock.calls[0]?.[0]?.actions?.[0]?.onClick?.(click);
	expect(reload).not.toHaveBeenCalled();
	const [reloadAnyway, cancel] = add.mock.calls[1]?.[0]?.actions ?? [];
	cancel?.onClick?.(click);
	expect(reload).not.toHaveBeenCalled();
	reloadAnyway?.onClick?.(click);
	expect(reload).toHaveBeenCalledOnce();
});
