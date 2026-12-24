import { expect, it, onTestFinished } from "vite-plus/test";
import { agentTurnDefaults } from "@tedix/api-contract/test/agent-turn-defaults";
import { coreTable } from "../core-store/client";
import { createMigratedPostgres } from "../test/test-postgres";
import { policyPacks } from "../schema/control-plane";
import { getAgentTurnDefaults } from "./agent-turn-defaults";
import { getWorkOnboarding } from "./work-onboarding";

const cases = [
	{
		slug: "agent-turn-defaults",
		section: "agentTurnDefaults",
		value: agentTurnDefaults(),
		read: getAgentTurnDefaults,
	},
	{
		slug: "work-onboarding",
		section: "workOnboarding",
		value: { version: 1, definition: { gadgets: [], requirements: null } },
		read: getWorkOnboarding,
	},
];
it.each(cases)(
	"$slug reads the published value and rejects missing or malformed configuration",
	async ({ slug, section, value, read }) => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		async function publish(version: number, snapshot: unknown) {
			await db.insert(coreTable(db, policyPacks)).values({
				id: `example-${version}`,
				name: "Example",
				slug,
				scope: "system",
				target: "shared",
				status: "active",
				version,
				publishedAt: "2026-01-01T00:00:00Z",
				publishedBy: "example-admin",
				definition: { [section]: snapshot } as never,
			});
		}

		await expect(read(db)).rejects.toThrow();
		await publish(1, value);
		expect(await read(db)).toEqual(value);
		await publish(2, {});
		await expect(read(db)).rejects.toThrow();
	},
);
