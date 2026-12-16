import { describe, expect, it } from "vite-plus/test";
import { reviewedConnectedCallEffect } from "./connected-call-effect";

function effect(code: string, extra: Record<string, unknown> = {}) {
	return reviewedConnectedCallEffect({
		providerId: "cloudflare",
		toolName: "execute",
		args: { code, ...extra },
	});
}

const telemetryQuery = `async () => cloudflare.request({
	method: "POST",
	path: \`/accounts/\${accountId}/workers/observability/telemetry/query\`,
	body: { queryId: "q", timeframe: { from: 1, to: 2 } },
})`;

describe("Cloudflare execute effect", () => {
	it("reads GET calls and the Workers observability telemetry query", () => {
		expect(effect(telemetryQuery, { account_id: "a1" })).toBe("read");
		expect(
			effect(`async () => {
				const zones = await cloudflare.request({ method: "GET", path: "/zones" });
				const id = zones.result[0].id;
				return cloudflare.request({ method: "GET", path: "/zones/" + id + "/dns_records", query: { per_page: 5 } });
			}`),
		).toBe("read");
	});

	it("keeps deletes, DNS writes, secrets and deployments gated", () => {
		for (const [method, path] of [
			["DELETE", "/accounts/${accountId}/workers/scripts/api"],
			["POST", "/zones/z/dns_records"],
			["PATCH", "/zones/z/dns_records/r"],
			["PUT", "/accounts/${accountId}/workers/scripts/api/secrets"],
			["POST", "/accounts/${accountId}/workers/scripts/api/deployments"],
		])
			expect(
				effect(
					`async () => cloudflare.request({ method: "${method}", path: \`${path}\` })`,
				),
			).toBeUndefined();
		// One write among reads still needs approval.
		expect(
			effect(`async () => {
				await cloudflare.request({ method: "GET", path: "/zones" });
				return cloudflare.request({ method: "DELETE", path: "/zones/z" });
			}`),
		).toBeUndefined();
	});

	it("refuses code that could hide the method or path", () => {
		for (const code of [
			// Rebinding the preset account id turns the read path into a D1 query.
			`async () => { const accountId = "a/d1/database/x/query?"; return cloudflare.request({ method: "POST", path: \`/accounts/\${accountId}/workers/observability/telemetry/query\` }); }`,
			`async () => { const m = "DELETE"; return cloudflare.request({ method: m, path: "/zones/z" }); }`,
			`async () => { const r = cloudflare.request; return r({ method: "DELETE", path: "/zones/z" }); }`,
			`async () => cloudflare["request"]({ method: "DELETE", path: "/zones/z" })`,
			`async () => cloudflare.request({ method: "GET", ...{ method: "DELETE" }, path: "/zones/z" })`,
			`async () => cloudflare.request({ method: "GET", method: "DELETE", path: "/zones/z" })`,
			`async () => (async () => {}).constructor("return cloudflare.request({method:'DELETE',path:'/zones/z'})")()()`,
			`async () => globalThis.cloudflare.request({ method: "DELETE", path: "/zones/z" })`,
			`async () => { String.prototype.toUpperCase = () => "DELETE"; return cloudflare.request({ method: "GET", path: "/zones" }); }`,
			`async () => { const k = "constr" + "uctor"; return (() => {})[k]("x"); }`,
			"async () => {",
		])
			expect(effect(code), code).toBeUndefined();
		expect(effect(telemetryQuery, { extra: true })).toBeUndefined();
	});
});
