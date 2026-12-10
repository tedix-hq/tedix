import { describe, expect, it, mock } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
	notifyObserver,
	observerSecrets,
} from "./notify-repository-observer.mjs";
const webhookId = "11111111-2222-4333-8444-555555555555";
const projectId = "66666666-7777-4888-8999-000000000000";
const observerUrl = `https://api.example/webhooks/repository-observer/${webhookId}/${projectId}`;
const script = resolve(import.meta.dirname, "notify-repository-observer.mjs");
function runScript(url: string) {
	const result = spawnSync(process.execPath, [script], {
		encoding: "utf8",
		env: {
			PATH: process.env.PATH,
			TEDIX_OBSERVER_URL: url,
			GITHUB_EVENT_NAME: "push",
			GITHUB_EVENT_PATH: "/nonexistent/event.json",
		},
	});
	const unmasked = `${result.stdout}\n${result.stderr}`
		.split("\n")
		.filter((line) => !line.startsWith("::add-mask::"))
		.join("\n");
	return { ...result, unmasked };
}
describe("observer URL in public logs", () => {
	it("masks the URL and both ids before any other output", () => {
		expect(observerSecrets(` ${observerUrl}\n`)).toEqual(
			expect.arrayContaining([observerUrl, webhookId, projectId]),
		);
		const { stdout, status, unmasked } = runScript(observerUrl);
		expect(status).toBe(1);
		const lines = stdout.split("\n");
		const firstOther = lines.findIndex(
			(line) => line && !line.startsWith("::add-mask::"),
		);
		for (const value of [observerUrl, webhookId, projectId])
			expect(lines.slice(0, firstOther)).toContain(`::add-mask::${value}`);
		for (const value of [webhookId, projectId, "repository-observer/"])
			expect(unmasked).not.toContain(value);
		expect(unmasked).toContain("::error::");
	});
});
describe("repository event notifier", () => {
	it("fails on rejected delivery and never treats it as a receipt", async () => {
		const fetcher = mock()
			.mockResolvedValueOnce(Response.json({ value: "ephemeral-token" }))
			.mockResolvedValueOnce(new Response("", { status: 503 }));
		await expect(
			notifyObserver(
				"https://api.example/observer",
				{},
				{
					env: {
						ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.example/request",
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
					},
					fetcher,
					delays: [],
				},
			),
		).rejects.toThrow("503");
		expect(fetcher.mock.calls[1]?.[1]?.redirect).toBe("error");
	});
});
