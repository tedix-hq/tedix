import { expect, test } from "bun:test";
import {
	analyzeWorkerRoutes,
	type SourceFile,
} from "./lint-worker-route-authz.ts";
import { validateWorkerIngressInventory } from "./worker-ingress-policy.ts";

function file(path: string, lines: string[]): SourceFile {
	return { path, text: lines.join("\n") };
}

test("extracted Hono routes need their own guard or a reason to be public", () => {
	const { routes } = analyzeWorkerRoutes(
		{
			app: "apps/fixture",
			guards: { "\\brequireSession\\(": "Checks the session." },
		},
		[
			file("apps/fixture/src/index.ts", ["const app = new Hono();"]),
			file("apps/fixture/src/guarded.ts", [
				"export function registerGuarded(app: Hono) {",
				'app.get("/guarded", (c) => requireSession(c));',
				"}",
			]),
			file("apps/fixture/src/unguarded.ts", [
				"export function registerUnguarded(app: Hono) {",
				'app.get("/unguarded", (c) => c.json({}));',
				"// authz: public",
				'app.get("/missing-reason", (c) => c.json({}));',
				"}",
			]),
		],
	);
	expect(
		Object.fromEntries(
			routes.map((route) => [route.label, route.classification]),
		),
	).toEqual({
		"GET /guarded": "guarded",
		"GET /missing-reason": "unguarded",
		"GET /unguarded": "unguarded",
	});
});

test("a pathname dispatch branch without a guard is unguarded", () => {
	const path = "apps/fixture/src/worker.ts";
	const { routes } = analyzeWorkerRoutes(
		{
			app: "apps/fixture",
			pathnameFiles: [path],
			guards: { "\\brequireSession\\(": "Checks the session." },
		},
		[
			file(path, [
				'if (url.pathname === "/_preview") {',
				"\treturn handlePreview(request);",
				"}",
			]),
		],
	);
	expect(routes.map((route) => route.classification)).toEqual(["unguarded"]);
});

test("rejects default workers.dev exposure for a service-only Worker", () => {
	const errors = validateWorkerIngressInventory(
		[
			{
				app: "apps/private",
				kind: "service-binding-only",
				workersDev: false,
				previewUrls: false,
				reason: "Private service-binding fixture with no public route.",
			},
		],
		new Map([["apps/private", { preview_urls: false }]]),
	);
	expect(errors).toHaveLength(1);
});
