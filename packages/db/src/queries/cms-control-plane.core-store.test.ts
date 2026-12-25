import { expect, it, vi } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { cmsQueryDb } from "./cms-control-plane/client";

it("rejects a D1 client before sending a statement", () => {
	const d1 = { prepare: vi.fn(), batch: vi.fn() } as unknown as D1Database;
	expect(() => cmsQueryDb(createDbQueryClient(d1))).toThrow(
		"CORE_STORE=postgres",
	);
	expect(d1.prepare).not.toHaveBeenCalled();
});
