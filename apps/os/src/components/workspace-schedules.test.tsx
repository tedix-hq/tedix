import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsWorkspaceSchedule } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { beforeEach, expect, it, onTestFinished, vi } from "vite-plus/test";
const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	allow: vi.fn(),
	revoke: vi.fn(),
	link: vi.fn(),
	unlink: vi.fn(),
	linkFactorySkills: vi.fn(),
	skills: vi.fn(),
	pause: vi.fn(),
	resume: vi.fn(),
	canManage: true,
}));
vi.mock("@/lib/tedi-permissions", () => ({
	useCanManageTedis: () => mocks.canManage,
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			resources: { list: vi.fn() },
			schedules: {
				list: mocks.list,
				allowPersonalRead: mocks.allow,
				link: mocks.link,
				unlink: mocks.unlink,
				linkFactorySkills: mocks.linkFactorySkills,
			},
		},
		tedis: { get: vi.fn() },
		modelCatalog: { list: vi.fn() },
		personalResourceDelegations: { list: vi.fn(), revoke: mocks.revoke },
		skills: {
			listByOrg: mocks.skills,
			pauseSchedule: mocks.pause,
			resumeSchedule: mocks.resume,
		},
	},
}));
import { WorkspaceSchedules } from "./workspace-schedules";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const RESOURCE_ID = "22222222-2222-4222-8222-222222222222";
const GRANT_ID = "33333333-3333-4333-8333-333333333333";

function schedule(
	personalRead: OsWorkspaceSchedule["personalRead"] = null,
): OsWorkspaceSchedule {
	return {
		resourceId: RESOURCE_ID,
		skillId: "skill-inbox",
		name: "Inbox cards",
		purpose: "Reads your inbox and writes action cards.",
		enabled: true,
		cron: "17 6 * * *",
		dailyTimes: [],
		nextRunAt: null,
		lastRun: null,
		personalRead,
		tediName: "Inbox Tedi",
		tediId: null,
		hasWorkflow: true,
	};
}
const gmail = {
	providerId: "google-gmail",
	providerName: "Gmail",
	toolIds: ["search_threads"],
	grantId: null,
	level: "none" as const,
	canAllow: true,
	lapsed: null,
};

beforeEach(() => {
	for (const mock of Object.values(mocks))
		if (typeof mock !== "boolean") mock.mockReset();
	mocks.canManage = true;
	mocks.list.mockResolvedValue({ items: [schedule()] });
});

async function settle() {
	await act(async () => {
		await new Promise((done) => setTimeout(done, 10));
	});
}

async function mount() {
	const node = document.createElement("div");
	document.body.appendChild(node);
	const root = createRoot(node);
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false },
			mutations: { retry: false },
		},
	});
	onTestFinished(async () => {
		await act(async () => root.unmount());
		client.clear();
		node.remove();
	});
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceSchedules workspaceId={WORKSPACE_ID} />
			</QueryClientProvider>,
		),
	);
	await settle();
	return node;
}

function button(scope: ParentNode, name: string) {
	return [...scope.querySelectorAll("button")].find(
		(button) =>
			(button.getAttribute("aria-label") ?? button.textContent?.trim()) ===
			name,
	);
}

async function click(scope: ParentNode, name: string) {
	const control = button(scope, name);
	if (!control) throw new Error(`Missing button: ${name}`);
	await act(async () => control.click());
	await settle();
}

const confirmation = () => document.querySelector("[role=alertdialog]");

it("keeps read access on Cancel and revokes the grant on confirmation", async () => {
	mocks.list.mockResolvedValue({
		items: [schedule({ ...gmail, grantId: GRANT_ID, level: "read" })],
	});
	mocks.revoke.mockImplementation(async () => {
		mocks.list.mockResolvedValue({ items: [schedule(gmail)] });
		return {};
	});
	const view = await mount();

	await click(view, "Stop");
	expect(confirmation()?.textContent).toContain(
		"loses read access to your Gmail",
	);
	await click(confirmation()!, "Cancel");
	expect(confirmation()).toBeNull();
	await click(view, "Stop");
	expect(mocks.revoke).not.toHaveBeenCalled();
	await click(confirmation()!, "Stop access");
	expect(mocks.revoke).toHaveBeenCalledExactlyOnceWith({ id: GRANT_ID });
	expect(button(view, "Let this read my Gmail (read-only)")).toBeDefined();
});

it("names the account list that still blocks an allowed skill", async () => {
	mocks.list.mockResolvedValue({
		items: [
			schedule({
				...gmail,
				grantId: GRANT_ID,
				level: "read",
				blockedBy: ["app"],
			}),
		],
	});
	const view = await mount();
	expect(view.textContent).toContain("All accounts of this app");
	expect(view.querySelector('a[href="/account/connections"]')).not.toBeNull();
});

it("says a reconnected account lost access and renews it only on the owner's click", async () => {
	mocks.list.mockResolvedValue({
		items: [
			schedule({
				...gmail,
				lapsed: {
					grantId: GRANT_ID,
					reason: "reconnected",
					level: "read",
					accountName: "Work",
				},
			}),
		],
	});
	mocks.allow.mockImplementation(async () => {
		mocks.list.mockResolvedValue({
			items: [schedule({ ...gmail, grantId: RESOURCE_ID, level: "read" })],
		});
		return { status: "allowed", grantId: RESOURCE_ID, blockedBy: [] };
	});
	const view = await mount();
	expect(view.textContent).toContain("lost access to your Gmail (Work)");
	expect(view.textContent).not.toContain("Reads your Gmail");
	expect(mocks.allow).not.toHaveBeenCalled();
	await click(view, "Renew access to my Gmail (Work) (read-only)");
	expect(mocks.allow).toHaveBeenCalledExactlyOnceWith({
		workspaceId: WORKSPACE_ID,
		resourceId: RESOURCE_ID,
		renewGrantId: GRANT_ID,
	});
	expect(view.textContent).toContain("Reads your Gmail (read-only)");
	expect(view.textContent).not.toContain("lost access");
});

it("leaves the session grant absent until the owner presses the named tedi button", async () => {
	mocks.list.mockResolvedValue({
		items: [
			schedule({
				...gmail,
				providerId: "tedix-session-activity",
				providerName: "session activity",
				workerName: "CTO",
				toolIds: ["list_agent_session_activity"],
			}),
		],
	});
	mocks.allow.mockResolvedValue({
		status: "allowed",
		grantId: GRANT_ID,
		blockedBy: [],
	});
	const view = await mount();
	expect(mocks.allow).not.toHaveBeenCalled();
	await click(view, "Let the CTO tedi read my session activity (read-only)");
	expect(mocks.allow).toHaveBeenCalledExactlyOnceWith({
		workspaceId: WORKSPACE_ID,
		resourceId: RESOURCE_ID,
	});
});

it("keeps the section and its Link skill button when the read fails, and retries", async () => {
	mocks.list.mockRejectedValueOnce(new Error("schedules unavailable"));
	const view = await mount();
	const section = view.querySelector('[aria-label="Skills and schedules"]')!;
	expect(section.textContent).toContain(
		"Skills and schedules could not be loaded",
	);
	expect(button(section, "Link skill")?.disabled).toBe(false);
	await click(section, "Try again");
	expect(section.textContent).toContain("Inbox cards");
	expect(section.textContent).not.toContain("could not be loaded");
});

it.each([
	["Link all 2", "Link Inbox cards"],
	["Link Inbox cards", "Link all 2"],
])("clears a failed %s error when %s succeeds", async (failed, succeeded) => {
	const message = "Could not link the skill.";
	const items = [
		{ skillId: "skill-inbox", name: "Inbox cards" },
		{ skillId: "skill-review", name: "Review cards" },
	].map((skill) => ({
		...skill,
		reason: "factory_project",
		status: "would_link",
	}));
	const linkResult = async () => {
		mocks.list.mockResolvedValue({ items: [schedule()] });
		return {};
	};
	mocks.list.mockResolvedValue({ items: [] });
	mocks.skills.mockResolvedValue({
		entries: [{ id: "skill-inbox", title: "Inbox cards" }],
	});
	mocks.link.mockImplementation(() =>
		failed === "Link Inbox cards"
			? Promise.reject(new Error(message))
			: linkResult(),
	);
	mocks.linkFactorySkills.mockImplementation(({ dryRun }) => {
		if (dryRun) return Promise.resolve({ items });
		return failed === "Link all 2"
			? Promise.reject(new Error(message))
			: linkResult();
	});

	const view = await mount();
	await click(view, "Link skill");
	const dialog = document.querySelector("[role=dialog]")!;
	await click(dialog, failed);
	expect(dialog.querySelector('[aria-live="polite"]')?.textContent).toContain(
		message,
	);
	await click(dialog, succeeded);
	expect(button(dialog, "Inbox cards is linked")?.disabled).toBe(true);
	expect(dialog.textContent).not.toContain(message);
});

it("keeps the skill linked on Cancel and removes it from the list on confirmation", async () => {
	mocks.unlink.mockImplementation(async () => {
		mocks.list.mockResolvedValue({ items: [] });
		return {};
	});
	const view = await mount();
	const unlink = "Unlink Inbox cards from this workspace";

	await click(view, unlink);
	expect(confirmation()?.textContent).toContain(
		"The skill and its schedule stay",
	);
	await click(confirmation()!, "Cancel");
	expect(confirmation()).toBeNull();
	await click(view, unlink);
	expect(mocks.unlink).not.toHaveBeenCalled();
	await click(confirmation()!, "Unlink");
	expect(mocks.unlink).toHaveBeenCalledExactlyOnceWith({
		workspaceId: WORKSPACE_ID,
		skillId: "skill-inbox",
	});
	expect(view.textContent).toContain("No skills run this workspace yet");
});

it("pauses a running schedule and resumes it again", async () => {
	mocks.pause.mockImplementation(async () => {
		mocks.list.mockResolvedValue({
			items: [{ ...schedule(), enabled: false }],
		});
		return {};
	});
	mocks.resume.mockImplementation(async () => {
		mocks.list.mockResolvedValue({ items: [schedule()] });
		return {};
	});
	const view = await mount();
	const pause = "Pause the schedule of Inbox cards";

	await click(view, pause);
	expect(mocks.pause).toHaveBeenCalledExactlyOnceWith({ id: "skill-inbox" });
	expect(view.textContent).toContain("Paused");
	await click(view, "Resume the schedule of Inbox cards");
	expect(mocks.resume).toHaveBeenCalledExactlyOnceWith({ id: "skill-inbox" });
	expect(button(view, pause)?.disabled).toBe(false);
});

it("hides the schedule control from people who cannot edit skills", async () => {
	mocks.canManage = false;
	const view = await mount();
	expect(view.textContent).toContain("Inbox cards");
	expect(button(view, "Pause the schedule of Inbox cards")).toBeUndefined();
});
