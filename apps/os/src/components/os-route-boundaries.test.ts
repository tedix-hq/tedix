/**
 * A tab open across a deploy fails its next lazy import against retired hashed
 * asset URLs. Only a reload onto the new manifest fixes that, but a reload
 * driven by a render failure is the shape of an infinite loop, so the bound
 * matters as much as the recovery.
 */

import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	OS_CHUNK_RELOAD_GUARD_KEY,
	reloadOnceForStaleChunk,
} from "./os-route-boundaries";

function fakeWindow() {
	const map = new Map<string, string>();
	const reload = vi.fn();
	return {
		reload,
		store: map,
		win: {
			sessionStorage: {
				getItem: (key: string) => map.get(key) ?? null,
				setItem: (key: string, value: string) => void map.set(key, value),
				removeItem: (key: string) => void map.delete(key),
			},
			location: { reload },
		},
	};
}

let harness: ReturnType<typeof fakeWindow>;

beforeEach(() => {
	harness = fakeWindow();
});

describe("reloadOnceForStaleChunk", () => {
	const staleChunk = new Error(
		"Failed to fetch dynamically imported module: /assets/descope-wc-B1x9.js",
	);

	it("reloads at most once per tab, even if the failure repeats", () => {
		expect(reloadOnceForStaleChunk(harness.win, staleChunk)).toBe(true);
		expect(harness.reload).toHaveBeenCalledTimes(1);
		expect(harness.store.get(OS_CHUNK_RELOAD_GUARD_KEY)).toBe("1");

		expect(reloadOnceForStaleChunk(harness.win, staleChunk)).toBe(false);
		expect(harness.reload).toHaveBeenCalledTimes(1);
	});

	it("stays on the page while offline, where a reload would leave Tedix", () => {
		vi.spyOn(navigator, "onLine", "get").mockReturnValueOnce(false);
		expect(reloadOnceForStaleChunk(harness.win, staleChunk)).toBe(false);
		expect(harness.reload).not.toHaveBeenCalled();
	});

	it("does not reload over an unsaved draft or consume the reload guard", () => {
		const input = document.createElement("textarea");
		input.value = "unfinished message";
		document.body.append(input);
		try {
			expect(reloadOnceForStaleChunk(harness.win, staleChunk)).toBe(false);
			expect(harness.reload).not.toHaveBeenCalled();
			expect(harness.store.size).toBe(0);
		} finally {
			input.remove();
		}
	});
});
