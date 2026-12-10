import { expect, it } from "vite-plus/test";
import { resolveOsTenant } from "@/shared/os-tenant";

it("binds only exact managed tenant hosts and rejects unrelated or malformed ones", () => {
	expect(resolveOsTenant("acme.os.tedix.dev")).toEqual({
		kind: "tenant",
		slug: "acme",
	});
	expect(resolveOsTenant("app.tedix.dev")).toEqual({ kind: "invalid" });
	expect(resolveOsTenant("-bad.os.tedix.dev")).toEqual({ kind: "invalid" });
	expect(resolveOsTenant("nested.tenant.os.tedix.tech")).toEqual({
		kind: "invalid",
	});
	expect(resolveOsTenant("os.attacker.tech")).toEqual({ kind: "invalid" });
});
