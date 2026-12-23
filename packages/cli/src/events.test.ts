import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEventWebhook, runEventWebhook } from "./events";
import { parseOptions } from "./options";

test("event webhook delete restores exact subscription targets after an interrupted set", async () => {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-event-webhook-"));
	const callback = "https://receiver.example.com/";
	const secret = `whsec_${Buffer.alloc(24, 42).toString("base64")}`;
	const organizationId = "8ebd107f-dd36-4181-964e-232e35d4f782";
	const options = { configDir, mcpUrl: "https://gateway.example.com/mcp" };
	const active = new Set<string>();
	let loseResponse = false;
	const client = {
		runCode: async () => ({ organizationId, actor: { userId: "test-owner" } }),
		rawRequest: async (method: string, params: Record<string, unknown>) => {
			expect(params.arguments).toEqual({ organization_id: organizationId });
			const name = String(params.name);
			if (method === "events/unsubscribe") {
				expect(params.delivery).toEqual({ mode: "webhook", url: callback });
				active.delete(name);
				return { resultType: "complete" };
			}
			expect(method).toBe("events/subscribe");
			expect(params.delivery).toEqual({
				mode: "webhook",
				url: callback,
				secret,
			});
			active.add(name);
			if (loseResponse) throw new Error("Connection lost after subscribe");
			return {
				resultType: "complete",
				id: "subscription-receipt",
				refreshBefore: "2026-12-11T19:00:00.000Z",
			};
		},
	};
	try {
		const { options: parsed } = parseOptions([
			"events",
			"webhook",
			"set",
			callback,
		]);
		const set = parseEventWebhook(
			parsed.positionals!,
			parsed.webhookEvents,
			secret,
		);
		await runEventWebhook(client, set, options);
		const change = parseOptions([
			"events",
			"webhook",
			"set",
			callback,
			"--events",
			"work.item.created",
		]).options;
		loseResponse = true;
		await expect(
			runEventWebhook(
				client,
				parseEventWebhook(change.positionals!, change.webhookEvents, secret),
				options,
			),
		).rejects.toThrow("Connection lost after subscribe");
		const stateDir = join(configDir, "event-webhooks");
		const state = readdirSync(stateDir).find((file) => file.endsWith(".json"))!;
		expect(readFileSync(join(stateDir, state), "utf8")).not.toContain(secret);
		expect(active).toEqual(
			new Set(["work.item.state_changed", "work.item.created"]),
		);
		const remove = parseEventWebhook(["webhook", "delete"]);
		expect((await runEventWebhook(client, remove, options)).removed).toBe(2);
		expect(active.size).toBe(0);
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
});
