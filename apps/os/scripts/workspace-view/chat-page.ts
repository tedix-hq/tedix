import {
	AGENT_BROWSER_CHAT_PATH,
	AgentBrowserChatReadResultSchema,
	AgentBrowserChatSendInputSchema,
	AgentBrowserChatTurnSchema,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import type { Page } from "playwright";
import * as z from "zod";
import { fetchWithAgent } from "./agent-session";

export async function checkChat<WorkProof extends object>(
	page: Page,
	osUrl: string,
	authorization: string,
	checkWork: () => Promise<WorkProof>,
) {
	const chatUrl = new URL("/chat", osUrl);
	const apiUrl = new URL(AGENT_BROWSER_CHAT_PATH, osUrl);
	const statusPath = "/auth/session-broker/status";
	const timeout = 50_000;
	const receipt = (headers: Record<string, string>) =>
		z.uuid().parse(headers["x-tedix-gateway-execution-id"]);
	const auth = {
		headers: { Authorization: authorization },
		maxRedirects: 0,
		timeout,
	};
	await page.route(
		(url) =>
			url.origin === chatUrl.origin &&
			(url.href === chatUrl.href ||
				[apiUrl.pathname, statusPath].includes(url.pathname)),
		async (route) => {
			const request = route.request();
			const path = new URL(request.url()).pathname;
			const method = request.method();
			const allowed =
				path === chatUrl.pathname
					? method === "GET" &&
						request.isNavigationRequest() &&
						request.frame() === page.mainFrame()
					: !request.isNavigationRequest() &&
						(path === statusPath
							? method === "GET"
							: ["GET", "POST", "DELETE"].includes(method));
			return allowed ? fetchWithAgent(route, authorization) : route.abort();
		},
	);
	const document = await page.goto(chatUrl.href, { timeout });
	if (!document?.ok())
		throw new Error(`Chat document refused (HTTP ${document?.status()}).`);
	const message = page.getByRole("textbox", { name: "Message Tedix" });
	await message.fill("Reply with only TEDIX BROWSER CHECK.", { timeout });
	const sentResponse = page.waitForResponse(
		(response) =>
			response.url() === apiUrl.href && response.request().method() === "POST",
		{ timeout },
	);
	await page
		.getByRole("button", { name: "Send", exact: true })
		.click({ timeout });
	const sent = await sentResponse;
	const { workspaceId, turnId } = AgentBrowserChatSendInputSchema.parse(
		sent.request().postDataJSON(),
	);
	const address = { workspaceId, turnId };
	let deleted = false;
	try {
		if (!sent.ok())
			throw new Error(`Chat send refused (HTTP ${sent.status()}).`);
		const turn = AgentBrowserChatTurnSchema.parse(await sent.json());
		if (turn.turnId !== turnId)
			throw new Error("Chat returned a different turn.");
		const replyUrl = new URL(apiUrl);
		replyUrl.search = new URLSearchParams(address).toString();
		const reply = page.getByTestId("agent-chat-reply");
		await reply.waitFor({ timeout });
		const read = await page.request.get(replyUrl.href, auth);
		if (!read.ok())
			throw new Error(`Chat read refused (HTTP ${read.status()}).`);
		const result = AgentBrowserChatReadResultSchema.parse(await read.json());
		if (
			result.turn?.status !== "finished" ||
			result.turn.conversationId !== turn.conversationId ||
			!result.turn.reply?.includes("TEDIX BROWSER CHECK") ||
			result.turn.reply !== (await reply.textContent())
		)
			throw new Error("The generated reply was not rendered in Chat.");
		const work = await checkWork();
		const deleteResponse = page.waitForResponse(
			(response) =>
				response.url() === apiUrl.href &&
				response.request().method() === "DELETE",
			{ timeout },
		);
		await page
			.getByRole("button", { name: "Delete chat", exact: true })
			.click({ timeout });
		const deletion = await deleteResponse;
		if (!deletion.ok())
			throw new Error(`Chat deletion refused (HTTP ${deletion.status()}).`);
		deleted = true;
		await page.getByText("Chat deleted", { exact: true }).waitFor({ timeout });
		const missing = await page.request.get(replyUrl.href, auth);
		const outsideGrant = new URL(apiUrl);
		outsideGrant.searchParams.set("workspaceId", crypto.randomUUID());
		const refused = await page.request.get(outsideGrant.href, auth);
		if (missing.status() !== 403 || refused.status() !== 403)
			throw new Error(
				`Expected refusal for deleted chat and ungranted workspace (HTTP ${missing.status()}, ${refused.status()}).`,
			);
		return {
			...work,
			chat: {
				url: chatUrl.href,
				workspaceId,
				conversationId: turn.conversationId,
				turnId,
				deleted,
				outsideGrantRefused: true,
				gatewayExecutionIds: {
					document: receipt(document.headers()),
					send: receipt(sent.headers()),
					reply: receipt(read.headers()),
					delete: receipt(deletion.headers()),
				},
			},
		};
	} finally {
		if (!deleted) {
			const cleanup = await page.request
				.delete(apiUrl.href, { ...auth, data: address })
				.catch(() => null);
			if (!cleanup?.ok())
				console.error(
					`Test chat cleanup unverified for turn ${turnId} (HTTP ${cleanup?.status() ?? "unknown"}).`,
				);
		}
	}
}
