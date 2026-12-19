import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeConversationWaitSchema } from "@tedix/api-contract/schemas/kernel-conversations";
import type { Page, Response, Route } from "playwright";
import * as z from "zod";

export async function checkHome(
	page: Page,
	osUrl: string,
	conversationId: string,
	stop: boolean,
) {
	const url = new URL("/chat", osUrl);
	url.searchParams.set("conversation", conversationId);
	const timeout = 30_000;
	const rpcUrl = (procedure: string) =>
		new URL(`/api/rpc/kernelRuntime/${procedure}`, url).href;
	const waitForRpc = (procedure: string) =>
		page.waitForResponse(
			(response) => {
				const request = response.request();
				return (
					response.url() === rpcUrl(procedure) &&
					request.method() === "POST" &&
					request.postDataJSON()?.json?.conversationId === conversationId
				);
			},
			{ timeout },
		);
	const readWaits = async (navigate: () => Promise<Response | null>) => {
		const [response] = await Promise.all([
			waitForRpc("listConversationWaits"),
			navigate().then((result) => {
				if (!result?.ok() || page.url() !== url.href)
					throw new Error(
						"Could not open Home chat with the test browser session.",
					);
			}),
		]);
		if (!response.ok())
			throw new Error(`Home wait list refused (HTTP ${response.status()}).`);
		return z
			.object({
				json: z.object({ waits: z.array(HomeConversationWaitSchema) }),
			})
			.parse(await response.json()).json.waits;
	};

	const waits = await readWaits(() => page.goto(url.href, { timeout }));
	if (!waits.length)
		throw new Error("The Home conversation has no active trigger to capture.");
	const lines = page.locator('[data-slot="chat-wait-lines"]');
	const button = lines.getByRole("button", {
		name: "Stop waiting",
		exact: true,
	});
	await button.first().waitFor({ timeout });
	const screenshot = join(
		await mkdtemp(join(tmpdir(), "tedix-os-home-")),
		"home-wait.png",
	);
	await lines.screenshot({ path: screenshot, timeout });
	const proof = { url: url.href, conversationId, screenshot };
	if (!stop)
		return { ...proof, activeTriggerIds: waits.map((wait) => wait.id) };

	const [wait] = waits;
	if (!wait || waits.length !== 1)
		throw new Error(
			"Use a Home test conversation with exactly one active trigger for --stop.",
		);
	const stopUrl = rpcUrl("stopConversationWait");
	const subscriptionId = wait.id;
	// A refetch can replace the visible wait between the screenshot and click.
	const guardStop = (route: Route) => {
		const request = route.request();
		const input = request.method() === "POST" && request.postDataJSON()?.json;
		return input?.conversationId === conversationId &&
			input?.subscriptionId === subscriptionId
			? route.continue()
			: route.fulfill({ status: 409, body: "The active trigger changed." });
	};
	await page.route(stopUrl, guardStop);
	const [response] = await Promise.all([
		waitForRpc("stopConversationWait"),
		button.click({ timeout }),
	]).finally(() => page.unroute(stopUrl, guardStop));
	if (!response.ok())
		throw new Error(`Stop waiting refused (HTTP ${response.status()}).`);
	const { json } = z
		.object({ json: z.object({ stopped: z.boolean() }) })
		.parse(await response.json());
	if (!json.stopped)
		throw new Error(
			"Stop waiting did not confirm the original active trigger was stopped.",
		);
	const refreshed = await readWaits(() => page.reload({ timeout }));
	if (refreshed.some((wait) => wait.id === subscriptionId))
		throw new Error("The trigger is still active after Stop waiting.");
	return { ...proof, subscriptionId, triggerStatus: "off" };
}
