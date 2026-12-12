import { describe, expect, test } from "bun:test";
import {
	analyzeWorkerRoutes,
	type SourceFile,
	validateWorkerIngressInventory,
	WORKER_APPS,
	type WorkerAppConfig,
} from "./lint-worker-route-authz.ts";

const HONO_GUARDS: WorkerAppConfig["guards"] = {
	"\\bisServiceBinding\\s*\\(":
		"Test guard: service-binding-only routes for the fixture app.",
};

function honoApp(overrides: Partial<WorkerAppConfig> = {}): WorkerAppConfig {
	return { app: "apps/fixture", guards: HONO_GUARDS, ...overrides };
}

function file(path: string, lines: string[]): SourceFile {
	return { path, text: lines.join("\n") };
}

describe("Hono route model", () => {
	test("a guard in one extracted module does not cover an unguarded route in another", () => {
		const config = WORKER_APPS.find((app) => app.app === "apps/api")!;
		const { routes } = analyzeWorkerRoutes(config, [
			file("apps/api/src/worker-app.ts", ["const app = new Hono();"]),
			file("apps/api/src/http/guarded.ts", [
				"export function registerGuarded(app: Hono) {",
				'app.get("/guarded", async (c) => { const user = await readMediaSession(c.req.raw, c.env, "api:artifacts"); if (!user) return c.text("Unauthorized", 401); return c.json({}); });',
				"}",
			]),
			file("apps/api/src/http/unguarded.ts", [
				"export function registerUnguarded(app: Hono) {",
				'app.get("/unguarded", (c) => c.json({}));',
				"}",
			]),
		]);
		expect(
			routes.map(({ label, classification }) => ({ label, classification })),
		).toEqual([
			{ label: "GET /guarded", classification: "guarded" },
			{ label: "GET /unguarded", classification: "unguarded" },
		]);
	});

	test("a bare authz: public stamp without a reason does not classify", () => {
		const { routes } = analyzeWorkerRoutes(honoApp(), [
			file("apps/fixture/src/index.ts", [
				"const app = new Hono();",
				"// authz: public",
				'app.get("/health", (c) => c.json({ ok: true }));',
			]),
		]);
		expect(routes[0]?.classification).toBe("unguarded");
	});
});

describe("pathname-branch model", () => {
	const PATH_GUARDS: WorkerAppConfig["guards"] = {
		"\\bwithBrokerApiSession\\s*\\(":
			"Test guard: requires the broker session cookie before proxying.",
	};

	function pathApp(): WorkerAppConfig {
		return {
			app: "apps/fixture",
			pathnameFiles: ["apps/fixture/src/worker.ts"],
			guards: PATH_GUARDS,
		};
	}

	test("a dispatch branch without a guard is unguarded", () => {
		const { routes } = analyzeWorkerRoutes(pathApp(), [
			file("apps/fixture/src/worker.ts", [
				'if (url.pathname === "/_preview") {',
				"\treturn handlePreview(request);",
				"}",
			]),
		]);
		expect(routes[0]?.key).toBe("apps/fixture/src/worker.ts::match /_preview");
		expect(routes[0]?.classification).toBe("unguarded");
	});
});

describe("Worker ingress inventory", () => {
	test("fails a service-only policy that exposes workers.dev", () => {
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
			new Map([["apps/private", {}]]),
		);
		expect(errors).toContain(
			"apps/private workers_dev is true, policy requires false",
		);
	});
});
