import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import * as z from "zod";
import type { AgentBrowserGateway } from "../src/auth/agent-browser-gateway";
import type { TestAccount } from "../../../packages/cli/src/lane-test-signin";
import { resolveAgentSession } from "./workspace-view/agent-session";
import {
	checkAppBindings,
	checkAppConfigVersions,
} from "./workspace-view/app-pages";
import { checkBilling } from "./workspace-view/billing-page";
import { checkChat } from "./workspace-view/chat-page";
import { checkConnectedAgents } from "./workspace-view/connected-agents";
import { checkHome } from "./workspace-view/home-page";
import { checkInteractionView } from "./workspace-view/interaction-page";
import { parseOsLink } from "./workspace-view/open-link";
import { saveBaselines } from "./workspace-view/report";
import { checkSidebarPages } from "./workspace-view/sidebar-pages";
import {
	acceptInvitationAsTestAccount,
	askWithTestSignIn,
	checkAppsWithTestSignIn,
	checkLinkWithTestSignIn,
	checkMachineAnswersWithTestSignIn,
	checkProvidersWithTestSignIn,
	checkWithTestSignIn,
} from "./workspace-view/sign-in-fixture";
import { checkTeam } from "./workspace-view/team-page";
import { checkWorkView } from "./workspace-view/work-page";
import {
	checkWorkspaceTimeline,
	checkWorkspaceView,
} from "./workspace-view/workspace-pages";

async function checkOsView() {
	// --sign-in comes first and keeps the other arguments where they were.
	const signIn = process.argv[2] === "--sign-in";
	if (signIn) process.argv.splice(2, 1);
	const account: TestAccount =
		signIn && process.argv[2] === "--member" ? "member" : "admin";
	if (account === "member") process.argv.splice(2, 1);
	const acceptInvitation = signIn && process.argv[2] === "--accept-invitation";
	const ask = signIn && process.argv[2] === "--ask";
	const pagesCheck = process.argv[2] === "--computers";
	const verifyPayments = process.argv[2] === "--payments-budget";
	const billing = process.argv[2] === "--billing";
	const team = process.argv[2] === "--team";
	const providers = signIn && process.argv[2] === "--providers";
	const apps = signIn && process.argv[2] === "--apps";
	const openLink = signIn && process.argv[2] === "--open";
	const machineAnswers =
		signIn && account === "admin" && process.argv[2] === "--machine-answers";
	const appBindings = process.argv[2] === "--app-bindings";
	const configVersions = process.argv[2] === "--app-config-versions";
	const timeline = process.argv[2] === "--workspace-timeline";
	const baselines = process.argv[2] === "--baselines";
	const home = process.argv[2] === "--home";
	const homeArgs = process.argv.slice(4);
	if (
		home &&
		!(
			homeArgs.length === 0 ||
			(homeArgs.length === 1 && homeArgs[0] === "--stop")
		)
	)
		throw new Error(
			"Usage: check-workspace-view.ts --home <conversation-id> [--stop]",
		);
	const storageState = home
		? process.env.TEDIX_HOME_CHECK_STORAGE_STATE
		: undefined;
	if (home && !storageState)
		throw new Error(
			"Set TEDIX_HOME_CHECK_STORAGE_STATE to the Playwright state for an authorized Home test seat.",
		);
	const chat = process.argv[2] === "--chat-and-work";
	const work = chat || process.argv[2] === "--work";
	const interaction = process.argv[2] === "--interaction";
	const connectedAgents = process.argv[2] === "--connected-agents";
	const id =
		pagesCheck ||
		billing ||
		verifyPayments ||
		team ||
		providers ||
		apps ||
		openLink ||
		machineAnswers ||
		acceptInvitation
			? ""
			: z
					.uuid()
					.parse(
						process.argv[
							work ||
							home ||
							baselines ||
							interaction ||
							timeline ||
							appBindings ||
							configVersions ||
							connectedAgents ||
							ask
								? 3
								: 2
						],
					)
					.toLowerCase();
	const { slug, osUrl, authorization, claims, agentSessionId } =
		await resolveAgentSession();
	if (
		verifyPayments &&
		z.uuid().parse(process.argv[3]) !== claims.organizationId
	)
		throw new Error(
			"The runner session must belong to the specified Payments test organization.",
		);
	if (signIn) {
		if (acceptInvitation) {
			const proof = await acceptInvitationAsTestAccount(
				osUrl,
				slug!,
				claims.organizationId,
				authorization,
				account,
			);
			console.log(JSON.stringify({ ...proof, account, agentSessionId }));
			return;
		}
		if (ask) {
			const proof = await askWithTestSignIn(
				osUrl,
				slug!,
				claims.organizationId,
				authorization,
				id,
				z.string().trim().min(1).parse(process.argv[4]),
				process.argv[5] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
				account,
			);
			console.log(JSON.stringify({ ...proof, account, agentSessionId }));
			return;
		}
		if (openLink) {
			const proof = await checkLinkWithTestSignIn(
				osUrl,
				slug!,
				claims.organizationId,
				authorization,
				parseOsLink(process.argv[3], osUrl),
				process.argv[4] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
				account,
			);
			console.log(JSON.stringify({ ...proof, agentSessionId }));
			return;
		}
		if (machineAnswers) {
			const proof = await checkMachineAnswersWithTestSignIn(
				osUrl,
				slug!,
				claims.organizationId,
				authorization,
				z
					.string()
					.regex(/^[a-z0-9-]+$/)
					.parse(process.argv[3]),
			);
			console.log(JSON.stringify({ ...proof, agentSessionId }));
			return;
		}
		if (apps) {
			const proof = await checkAppsWithTestSignIn(
				osUrl,
				slug!,
				claims.organizationId,
				authorization,
				process.argv[3] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
				account,
			);
			console.log(JSON.stringify({ ...proof, agentSessionId }));
			return;
		}
		if (providers) {
			const proof = await checkProvidersWithTestSignIn(
				osUrl,
				slug!,
				claims.organizationId,
				authorization,
				z.enum(["admin", "member"]).parse(process.argv[3]),
				process.argv[4] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
			);
			console.log(JSON.stringify({ ...proof, agentSessionId }));
			return;
		}
		if (!work || chat)
			throw new Error(
				"Usage: check-workspace-view.ts --sign-in --work <work-item-id> [screenshot-dir]\n       check-workspace-view.ts --sign-in --providers admin|member [screenshot-dir]\n       check-workspace-view.ts --sign-in --apps [screenshot-dir]\n       check-workspace-view.ts --sign-in --open <os-link> [screenshot-dir]\n       check-workspace-view.ts --sign-in --machine-answers <test-organization>\n       check-workspace-view.ts --sign-in --ask <workspace-id> <question> [screenshot-dir]\n       check-workspace-view.ts --sign-in --accept-invitation\n       Add --member after --sign-in to use the test member instead of the test admin.",
			);
		const proof = await checkWithTestSignIn(
			osUrl,
			slug!,
			claims.organizationId,
			authorization,
			id,
			account,
		);
		console.log(JSON.stringify({ ...proof, agentSessionId }));
		return;
	}
	if (baselines) {
		const gateway: AgentBrowserGateway = {
			service: { fetch: (request) => fetch(request) },
			tenantSlug: slug!,
			organizationId: z.string().parse(claims.organizationId),
		};
		const dir =
			process.argv[4] ?? join(tmpdir(), `tedix-os-baselines-${Date.now()}`);
		console.log(
			JSON.stringify(
				await saveBaselines(gateway, authorization, agentSessionId, id, dir),
			),
		);
		return;
	}
	const browser = await chromium.launch({ headless: true });
	try {
		const context = await browser.newContext({
			serviceWorkers: "block",
			storageState,
		});
		const page = await context.newPage();
		if (home) {
			console.log(
				JSON.stringify({
					...(await checkHome(page, osUrl, id, homeArgs[0] === "--stop")),
					agentSessionId,
				}),
			);
			return;
		}
		if (appBindings) {
			console.log(
				JSON.stringify(
					await checkAppBindings(
						page,
						osUrl,
						id,
						authorization,
						agentSessionId,
					),
				),
			);
			return;
		}
		if (connectedAgents) {
			console.log(
				JSON.stringify(
					await checkConnectedAgents(
						page,
						osUrl,
						id,
						authorization,
						agentSessionId,
						z.uuid().parse(claims.organizationId),
						process.argv[4] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
					),
				),
			);
			return;
		}
		if (configVersions) {
			const at = process.argv.indexOf("--approval-minutes", 4);
			const minutes = at > 0 ? Number(process.argv[at + 1]) : 20;
			const screenshotDir =
				process.argv[4] && !process.argv[4].startsWith("--")
					? process.argv[4]
					: join(tmpdir(), `tedix-os-check-${Date.now()}`);
			console.log(
				JSON.stringify(
					await checkAppConfigVersions(
						page,
						osUrl,
						id,
						authorization,
						agentSessionId,
						screenshotDir,
						(Number.isFinite(minutes) && minutes > 0 ? minutes : 20) * 60_000,
					),
				),
			);
			return;
		}
		if (team) {
			console.log(
				JSON.stringify(
					await checkTeam(
						page,
						osUrl,
						authorization,
						agentSessionId,
						process.argv[3] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
						process.argv[4],
					),
				),
			);
			return;
		}
		if (pagesCheck || billing || verifyPayments) {
			const screenshotDir =
				process.argv[verifyPayments ? 4 : 3] ??
				join(tmpdir(), `tedix-os-check-${Date.now()}`);
			const check = billing ? checkBilling : checkSidebarPages;
			console.log(
				JSON.stringify(
					await check(
						page,
						osUrl,
						authorization,
						agentSessionId,
						screenshotDir,
						verifyPayments,
					),
				),
			);
			return;
		}
		if (timeline) {
			const flag = (name: string) => {
				const at = process.argv.indexOf(name, 4);
				return at > 0 ? process.argv[at + 1] : undefined;
			};
			const optionalId = (name: string) => {
				const value = flag(name);
				return value === undefined
					? undefined
					: z.uuid().parse(value).toLowerCase();
			};
			console.log(
				JSON.stringify(
					await checkWorkspaceTimeline(
						page,
						osUrl,
						authorization,
						agentSessionId,
						{
							workspaceId: id,
							projectId: optionalId("--project"),
							workItemId: optionalId("--item"),
							screenshotDir:
								flag("--out") ?? join(tmpdir(), `tedix-os-check-${Date.now()}`),
						},
					),
				),
			);
			return;
		}
		if (interaction) {
			const screenshotDir =
				process.argv[4] ?? join(tmpdir(), `tedix-os-check-${Date.now()}`);
			console.log(
				JSON.stringify(
					await checkInteractionView(
						page,
						osUrl,
						id,
						authorization,
						agentSessionId,
						screenshotDir,
					),
				),
			);
			return;
		}
		if (work) {
			const readWork = async () =>
				checkWorkView(
					chat ? await context.newPage() : page,
					osUrl,
					id,
					authorization,
					agentSessionId,
				);
			const proof = chat
				? await checkChat(page, osUrl, authorization, readWork)
				: await readWork();
			console.log(JSON.stringify(proof));
			return;
		}
		console.log(
			JSON.stringify(
				await checkWorkspaceView(
					page,
					osUrl,
					id,
					authorization,
					agentSessionId,
				),
			),
		);
	} finally {
		await browser.close();
	}
}

if (import.meta.main) await checkOsView();
