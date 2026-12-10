import { afterEach, expect, it, vi } from "vite-plus/test";
import { osToastManager } from "@/components/kumo/toast";
import { reloadOnceForStaleChunk } from "@/components/os-route-boundaries";
import { installOsVersionNotice } from "./os-version-notice";

vi.mock("@/components/os-route-boundaries", () => ({
	reloadOnceForStaleChunk: vi.fn(),
}));
let cleanup: (() => void) | undefined;
afterEach(() => {
	cleanup?.();
	document.body.replaceChildren();
	window.sessionStorage.clear();
	vi.restoreAllMocks();
});

it("asks before the manual Reload action drops an unsaved draft", () => {
	vi.mocked(reloadOnceForStaleChunk).mockReturnValue(false);
	const add = vi.spyOn(osToastManager, "add");
	const reload = vi
		.spyOn(window.location, "reload")
		.mockImplementation(() => {});
	cleanup = installOsVersionNotice();
	window.dispatchEvent(new Event("vite:preloadError", { cancelable: true }));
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
