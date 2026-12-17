import { expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerPlacement } from "./lane-dispatch-policy";
import {
	localExecutors,
	parseRoutingPolicy,
	type ExecutorAvailability,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";

test.each(["organization revision", "routing file"] as const)(
	"keeps discovered routes after a new %s without probing again",
	async (source) => {
		const directory = mkdtempSync(join(tmpdir(), "tedix-placement-"));
		try {
			const path = join(directory, "lane-routing.json");
			const routing: Omit<RoutingPolicy, "budgetFiles"> = {
				version: 1,
				nearLimitPercent: 10,
				signalMaxAgeMs: 60_000,
				rules: [
					{
						name: "default",
						tags: [],
						sizes: [],
						risks: [],
						routes: [
							{ executor: "t3", model: "opencode/primary/example-model" },
							{ executor: "opencode", model: "primary/example-model" },
						],
					},
				],
			};
			writeFileSync(path, JSON.stringify({ ...routing, budgetFiles: {} }));
			let revision = 1;
			const modelCatalog = mock(async () => [
				{ provider: "alternate", models: ["example-model"] },
			]);
			const placement = new RunnerPlacement(
				directory,
				{
					executor: "any-local",
					coordinated: false,
					acceptProposed: false,
					repo: directory,
					scope: [],
					install: false,
					once: false,
					...(source === "routing file" ? { routingConfig: path } : {}),
				},
				() => {},
				async () => ({
					current:
						source === "organization revision"
							? {
									revision,
									updatedAt: "2026-01-01T00:00:00Z",
									updatedBy: "owner",
									policy: { routing, runners: ["t3", "opencode"] },
								}
							: null,
				}),
				{ modelCatalog },
				Object.fromEntries(
					localExecutors.map((executor) => [executor, { available: true }]),
				) as Record<LocalExecutor, ExecutorAvailability>,
				() => ({ available: false }),
			);
			await placement.refresh();
			placement.updateProviders([
				{
					id: "opencode",
					available: true,
					models: [{ id: "alternate/example-model" }],
					headroom: () => undefined,
				},
			]);
			await placement.readModelCatalog("opencode");
			const routes = placement.policy.rules[0]!.routes;
			expect(routes).toContainEqual({
				executor: "t3",
				model: "opencode/alternate/example-model",
			});
			expect(routes).toContainEqual({
				executor: "opencode",
				model: "alternate/example-model",
			});

			routing.nearLimitPercent = 20;
			if (source === "organization revision") {
				revision++;
				await placement.refresh();
			} else {
				writeFileSync(path, JSON.stringify({ ...routing, budgetFiles: {} }));
				placement.reload();
			}

			expect(placement.policy.nearLimitPercent).toBe(20);
			expect(placement.policy.rules[0]!.routes).toEqual(routes);
			expect(modelCatalog).toHaveBeenCalledTimes(1);
			expect(
				parseRoutingPolicy(readFileSync(path, "utf8")).rules[0]!.routes,
			).toEqual(routing.rules[0]!.routes);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
