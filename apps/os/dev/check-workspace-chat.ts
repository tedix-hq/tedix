import { randomInt, randomUUID } from "node:crypto";
import { buildSurfaceUrl } from "@tedix/tenant-directory";
import * as z from "zod";
import {
	mailpitInbox,
	readBrowserSession,
	readTestInboxConfig,
	withTestEmailSession,
} from "./test-email-sign-in";

async function checkWorkspaceChat(env: NodeJS.ProcessEnv) {
	const slug = env.OS_CHAT_CHECK_TENANT_SLUG;
	const tenantId = env.OS_CHAT_CHECK_TENANT_ID;
	const subject = env.OS_CHAT_CHECK_SUBJECT;
	const workspace = z.uuid().safeParse(env.OS_CHAT_CHECK_WORKSPACE_ID);
	if (
		!slug ||
		!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
		!tenantId ||
		!subject ||
		!workspace.success
	) {
		throw new Error(
			"Set the test tenant slug and ID, identity subject, and Workspace ID.",
		);
	}
	const inbox = readTestInboxConfig(env);
	if (!inbox.mailpit.startsWith("https://") || !inbox.authorization) {
		throw new Error(
			"Workspace chat checks require a private, authenticated HTTPS test inbox.",
		);
	}
	const workspaceUrl = new URL(
		`/workspace/${workspace.data}?pane=chat`,
		buildSurfaceUrl("os", slug)!,
	);
	const login = new URL("https://os.tedix.dev/account/organizations");
	login.searchParams.set("returnTo", workspaceUrl.href);

	return withTestEmailSession(mailpitInbox(inbox), login, async (page) => {
		await page.setViewportSize({ width: 800, height: 900 });
		await page.goto(login.href, { waitUntil: "domcontentloaded" });
		await page.waitForURL(workspaceUrl.href);
		const composer = page.getByRole("textbox", {
			name: "Message the workspace",
			exact: true,
		});
		await composer.waitFor();
		const session = await readBrowserSession(page, workspaceUrl.origin);
		if (
			page.url() !== workspaceUrl.href ||
			!session.authenticated ||
			session.subject !== subject ||
			session.tenantId !== tenantId ||
			session.user?.email?.toLowerCase() !== inbox.email
		) {
			throw new Error(
				"The Workspace session did not match the test identity and tenant.",
			);
		}

		const nonce = randomUUID();
		const operand = randomInt(100_000, 1_000_000);
		const result = `${nonce}:${operand * 37}`;
		const message = `Use run_code to run this JavaScript module and reply with its returned value. Make no other tool calls or changes. Script: export default async () => "${nonce}:" + (${operand} * 37);`;
		await composer.fill(message);
		await page.getByRole("button", { name: "Send", exact: true }).click();

		const turn = page
			.getByTestId("workspace-chat-turn")
			.filter({ hasText: nonce });
		await turn
			.and(page.locator('[data-status="done"]'))
			.waitFor({ timeout: 90_000 });
		const reply = turn
			.locator(".workspace-chat-prose")
			.filter({ hasText: result });
		await reply.first().waitFor();
		await turn.locator(".workspace-chat-activity-summary").click();
		const script = turn
			.getByTestId("workspace-chat-step")
			.and(page.locator('[data-status="ok"]'))
			.filter({ hasText: "Running a script" });
		await script
			.getByRole("button", { name: "Running a script", exact: true })
			.click();
		await turn
			.getByTestId("workspace-chat-step-detail")
			.locator(':text-is("Result") + pre')
			.filter({ hasText: result })
			.waitFor();
		const conversation = z
			.uuid()
			.parse(new URL(page.url()).searchParams.get("conversation"));
		workspaceUrl.searchParams.set("conversation", conversation);
		return {
			conversationUrl: workspaceUrl.href,
			turnId: z
				.string()
				.min(1)
				.parse(await turn.getAttribute("data-chat-turn-id")),
			result,
		};
	});
}

if (import.meta.main) {
	try {
		console.log(JSON.stringify(await checkWorkspaceChat(process.env)));
	} catch (error) {
		console.error((error as Error).message);
		process.exitCode = 1;
	}
}
