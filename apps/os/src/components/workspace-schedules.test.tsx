import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsWorkspaceSchedule } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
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
	personalRead: OsWorkspaceSchedule["personalRead"],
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
};

beforeEach(() => {
	for (const mock of Object.values(mocks))
		if (typeof mock !== "boolean") mock.mockReset();
	mocks.canManage = true;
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
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceSchedules workspaceId={WORKSPACE_ID} />
			</QueryClientProvider>,
		),
	);
	await settle();
	return {
		node,
		button: (label: string) =>
			[...node.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === label,
			),
		close: async () => {
			await act(async () => root.unmount());
			client.clear();
			node.remove();
		},
	};
}

describe("personal read on a scheduled skill", () => {
	const dialogButton = (label: string) =>
		[...document.body.querySelectorAll("[role=alertdialog] button")].find(
			(button) => button.textContent?.trim() === label,
		) as HTMLButtonElement | undefined;

	it("asks before stopping, and Cancel does not revoke the grant", async () => {
		mocks.list.mockResolvedValue({
			items: [schedule({ ...gmail, grantId: GRANT_ID, level: "read" })],
		});
		const view = await mount();
		try {
			await act(async () => view.button("Stop")!.click());
			await settle();
			expect(document.body.textContent).toContain(
				"This skill loses read access to your Gmail until you allow it again.",
			);
			expect(mocks.revoke).not.toHaveBeenCalled();
			await act(async () => dialogButton("Cancel")!.click());
			await settle();
			expect(mocks.revoke).not.toHaveBeenCalled();
		} finally {
			await view.close();
		}
	});

	it("stops an active read by revoking the owner's grant once confirmed", async () => {
		mocks.list
			.mockResolvedValueOnce({
				items: [schedule({ ...gmail, grantId: GRANT_ID, level: "read" })],
			})
			.mockResolvedValue({ items: [schedule(gmail)] });
		mocks.revoke.mockResolvedValue({});
		const view = await mount();
		try {
			await act(async () => view.button("Stop")!.click());
			await settle();
			expect(mocks.revoke).not.toHaveBeenCalled();
			await act(async () => dialogButton("Stop access")!.click());
			await settle();
			expect(mocks.revoke).toHaveBeenCalledWith({ id: GRANT_ID });
			expect(view.button("Let this read my Gmail (read-only)")).toBeDefined();
		} finally {
			await view.close();
		}
	});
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
	mocks.allow.mockResolvedValue({ status: "allowed", grantId: GRANT_ID });
	const view = await mount();
	try {
		expect(mocks.allow).not.toHaveBeenCalled();
		const button = view.button(
			"Let the CTO tedi read my session activity (read-only)",
		);
		expect(button).toBeDefined();
		await act(async () => button!.click());
		await settle();
		expect(mocks.allow).toHaveBeenCalledWith({
			workspaceId: WORKSPACE_ID,
			resourceId: RESOURCE_ID,
		});
	} finally {
		await view.close();
	}
});

it("keeps the section and its Link skill button when the read fails, and retries", async () => {
	mocks.list
		.mockRejectedValueOnce(new Error("schedules unavailable"))
		.mockResolvedValue({ items: [schedule(null)] });
	const view = await mount();
	try {
		expect(view.node.textContent).toContain("Skills and schedules");
		expect(view.node.textContent).toContain(
			"Skills and schedules could not be loaded",
		);
		expect(view.button("Link skill")).toBeDefined();
		await act(async () => view.button("Retry")!.click());
		await settle();
		expect(mocks.list).toHaveBeenCalledTimes(2);
		expect(view.node.textContent).toContain("Inbox cards");
		expect(view.node.textContent).not.toContain("could not be loaded");
	} finally {
		await view.close();
	}
});

it.each([
	["Link all 2", "Link"],
	["Link", "Link all 2"],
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
	const linkResult = () => {
		mocks.list.mockResolvedValue({ items: [schedule(null)] });
		return Promise.resolve({});
	};
	mocks.list.mockResolvedValue({ items: [] });
	mocks.skills.mockResolvedValue({
		entries: [{ id: "skill-inbox", title: "Inbox cards" }],
	});
	mocks.link.mockImplementation(() =>
		failed === "Link" ? Promise.reject(new Error(message)) : linkResult(),
	);
	mocks.linkFactorySkills.mockImplementation(({ dryRun }) => {
		if (dryRun) return Promise.resolve({ items });
		return failed === "Link all 2"
			? Promise.reject(new Error(message))
			: linkResult();
	});

	const view = await mount();
	try {
		await act(async () => view.button("Link skill")!.click());
		await settle();
		const dialog = document.querySelector(
			"[data-workspace-skill-link-dialog]",
		)!;
		const clickLink = async (label: string) => {
			const button = [...dialog.querySelectorAll("button")].find(
				(button) => button.textContent?.trim() === label,
			);
			await act(async () => button!.click());
			await settle();
		};
		await clickLink(failed);
		expect(dialog.textContent).toContain(message);
		await clickLink(succeeded);
		expect(
			dialog.querySelector("button[aria-label='Inbox cards is linked']"),
		).not.toBeNull();
		expect(dialog.textContent).not.toContain(message);
	} finally {
		await view.close();
	}
});

describe("unlinking a skill", () => {
	const dialogButton = (label: string) =>
		[...document.body.querySelectorAll("[role=alertdialog] button")].find(
			(button) => button.textContent?.trim() === label,
		) as HTMLButtonElement | undefined;

	it("asks first, and Cancel makes no unlink call", async () => {
		mocks.list.mockResolvedValue({ items: [schedule(null)] });
		const view = await mount();
		try {
			await act(async () => view.button("Unlink")!.click());
			await settle();
			expect(document.body.textContent).toContain(
				"The skill and its schedule stay, but they stop running for this workspace.",
			);
			expect(mocks.unlink).not.toHaveBeenCalled();
			await act(async () => dialogButton("Cancel")!.click());
			await settle();
			expect(mocks.unlink).not.toHaveBeenCalled();
		} finally {
			await view.close();
		}
	});

	it("unlinks once the person confirms", async () => {
		mocks.list
			.mockResolvedValueOnce({ items: [schedule(null)] })
			.mockResolvedValue({ items: [] });
		mocks.unlink.mockResolvedValue({});
		const view = await mount();
		try {
			await act(async () => view.button("Unlink")!.click());
			await settle();
			expect(mocks.unlink).not.toHaveBeenCalled();
			await act(async () => dialogButton("Unlink")!.click());
			await settle();
			expect(mocks.unlink).toHaveBeenCalledWith({
				workspaceId: WORKSPACE_ID,
				skillId: "skill-inbox",
			});
		} finally {
			await view.close();
		}
	});
});

describe("pausing a schedule", () => {
	it("pauses a running schedule and resumes it again", async () => {
		mocks.list
			.mockResolvedValueOnce({ items: [schedule(null)] })
			.mockResolvedValueOnce({
				items: [{ ...schedule(null), enabled: false }],
			})
			.mockResolvedValue({ items: [schedule(null)] });
		mocks.pause.mockResolvedValue({});
		mocks.resume.mockResolvedValue({});
		const view = await mount();
		try {
			await act(async () => view.button("Pause")!.click());
			await settle();
			expect(mocks.pause).toHaveBeenCalledWith({ id: "skill-inbox" });
			expect(view.node.textContent).toContain("Paused");
			await act(async () => view.button("Resume")!.click());
			await settle();
			expect(mocks.resume).toHaveBeenCalledWith({ id: "skill-inbox" });
			expect(view.button("Pause")).toBeDefined();
		} finally {
			await view.close();
		}
	});

	it("hides the control from people who cannot edit skills", async () => {
		mocks.canManage = false;
		mocks.list.mockResolvedValue({ items: [schedule(null)] });
		const view = await mount();
		try {
			expect(view.button("Pause")).toBeUndefined();
		} finally {
			await view.close();
		}
	});
});
