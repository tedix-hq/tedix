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
	const calls: unknown[] = [];
	let loseResponse = false;
	const client = {
		runCode: async () => ({ organizationId, actor: { userId: "test-owner" } }),
		rawRequest: async (method: string, params: Record<string, unknown>) => {
			calls.push({ method, params });
			const name = String(params.name);
			if (method === "events/unsubscribe") {
				active.delete(name);
				return { resultType: "complete" };
			}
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
		const receipt = await runEventWebhook(client, set, options);
		expect(receipt.subscriptions.map((sub) => sub.name)).toEqual([
			"work.item.state_changed",
		]);
		expect(calls[0]).toEqual({
			method: "events/subscribe",
			params: {
				name: "work.item.state_changed",
				arguments: { organization_id: organizationId },
				delivery: { mode: "webhook", url: callback, secret },
			},
		});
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
		expect(active.size).toBe(2);
		const remove = parseEventWebhook(["webhook", "delete"]);
		expect(await runEventWebhook(client, remove, options)).toEqual({
			subscriptions: [],
			removed: 2,
		});
		expect(active.size).toBe(0);
		expect(calls.slice(-2)).toEqual(
			["work.item.state_changed", "work.item.created"].map((name) => ({
				method: "events/unsubscribe",
				params: {
					name,
					arguments: { organization_id: organizationId },
					delivery: { mode: "webhook", url: callback },
				},
			})),
		);
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
});
