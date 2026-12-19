import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	isPushEndpoint,
	webPushTemplate,
} from "@tedix/api-contract/schemas/web-push";
import { deliverWebPush } from "./web-push";
import type { BaseContext } from "../rpc/context";
import type { KernelRuntimeEvent } from "@tedix/db/schema/runtime-event-ledgers";

const mocks = vi.hoisted(() => ({
	run: vi.fn(),
	recordNotification: vi.fn(),
	member: vi.fn(),
	members: vi.fn(),
	access: vi.fn(),
	configs: vi.fn(),
	visible: vi.fn(),
	remove: vi.fn(),
	build: vi.fn(),
}));
vi.mock("@tedix/db/queries/kernel-run-reads", () => ({
	getKernelRuntimeRun: mocks.run,
}));
vi.mock("@tedix/db/queries/kernel-run-updates", () => ({
	recordKernelRunWakeNotification: mocks.recordNotification,
}));
vi.mock("@tedix/db/queries/kernel-conversations/reads", () => ({
	getKernelConversation: vi.fn(async () => ({
		workspaceId: "00000000-0000-4000-8000-00000000000a",
	})),
}));
vi.mock("@tedix/db/queries/os-workspaces/projects", () => ({
	listOsWorkspaceProjects: vi.fn(async () => [{ projectId: "project-a" }]),
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: mocks.member,
}));
vi.mock("@tedix/db/queries/member-memberships", () => ({
	getMembersByOrganization: mocks.members,
}));
vi.mock("@tedix/db/queries/os-workspaces/workspaces", () => ({
	getOsWorkspace: vi.fn(async () => ({ id: "space-a" })),
	isOsWorkspaceVisibleTo: vi.fn(() => true),
}));
vi.mock("../kernel/conversation-access", () => ({
	resolveKernelConversationAccess: mocks.access,
}));
vi.mock("@tedix/db/queries/web-push", () => ({
	listPushConfigs: mocks.configs,
	hasVisiblePushConversation: mocks.visible,
	deletePushConfig: mocks.remove,
}));
vi.mock("@block65/webcrypto-web-push", () => ({
	buildPushPayload: mocks.build,
}));
const event = {
	id: "event-a",
	organizationId: "org-a",
	runId: "run-a",
	conversationId: "chat-a",
	kind: "run.completed",
	payload: { status: "completed", content: "private conversation" },
} as KernelRuntimeEvent;
const context = {
	db: {},
	env: {
		VAPID_PUBLIC_KEY: "public",
		VAPID_PRIVATE_KEY: "private",
		VAPID_SUBJECT: "mailto:operator@example.test",
	},
} as BaseContext;

beforeEach(() => {
	vi.clearAllMocks();
	mocks.members.mockResolvedValue([]);
	mocks.run.mockResolvedValue({
		metadata: {
			pushRecipient: { descopeUserId: "subject-a", personStarted: true },
		},
	});
	mocks.member.mockResolvedValue({
		status: "active",
		userId: "person-a",
		descopeUserId: "subject-a",
		name: "Avery Smith",
	});
	mocks.access.mockResolvedValue({ allowed: true });
	mocks.visible.mockResolvedValue(false);
	mocks.configs.mockImplementation(async (_db, _scope, prefix) =>
		prefix === "preferences"
			? []
			: [
					{
						key: "subscription:one",
						value: {
							endpoint: "https://web.push.apple.com/device",
							keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
						},
					},
				],
	);
	mocks.build.mockResolvedValue({ method: "POST", body: "encrypted" });
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(null, { status: 201 })),
	);
});

describe("Web Push delivery", () => {
	it.each([
		{ status: 201, visible: false, result: "accepted" },
		{ status: 410, visible: false, result: "not_sent" },
		{ status: 201, visible: true, result: "skipped" },
	])(
		"records a woken reply's web push as $result",
		async ({ status, visible, result }) => {
			mocks.run.mockResolvedValueOnce({
				metadata: {
					pushRecipient: {
						descopeUserId: "subject-a",
						personStarted: true,
						platformWake: true,
					},
				},
			});
			mocks.visible.mockResolvedValueOnce(visible);
			vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status }));

			await deliverWebPush(context, {
				...event,
				kind: "message.completed",
				payload: { role: "assistant", content: "private conversation" },
				runtimeMetadata: {
					source: "kernelRuntime.delegationCompletion",
					childRunStatus: "completed",
				},
			});

			expect(mocks.configs).toHaveBeenCalledWith(
				context.db,
				{ organizationId: "org-a", userId: "person-a" },
				"preferences",
			);
			expect(fetch).toHaveBeenCalledTimes(visible ? 0 : 1);
			expect(mocks.recordNotification).toHaveBeenCalledWith(context.db, {
				id: "run-a",
				organizationId: "org-a",
				notification: {
					recipientId: "subject-a",
					recipientName: "Avery Smith",
					channel: "web_push",
					result,
				},
			});
		},
	);

	it("reports a push redirect without following it or deleting the subscription", async () => {
		vi.mocked(fetch).mockResolvedValueOnce(
			new Response(null, {
				status: 302,
				headers: { location: "https://elsewhere.example/push" },
			}),
		);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			await deliverWebPush(context, event);
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(fetch).toHaveBeenCalledWith(
				"https://web.push.apple.com/device",
				expect.objectContaining({ redirect: "manual" }),
			);
			expect(warn).toHaveBeenCalledWith("web_push_rejected", { status: 302 });
			expect(mocks.remove).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});
	it("uses fixed templates and a Deck link without conversation text", async () => {
		await deliverWebPush(context, event);
		const message = JSON.parse(mocks.build.mock.calls[0][0].data);
		expect(message).toMatchObject(webPushTemplate("finished"));
		expect(JSON.stringify(message)).not.toContain("private conversation");
		expect(fetch).toHaveBeenCalledWith(
			"https://web.push.apple.com/device",
			expect.objectContaining({ redirect: "manual" }),
		);
	});
	it("does not send to a revoked member, inaccessible conversation, or stale arbitrary endpoint", async () => {
		mocks.member.mockResolvedValueOnce({
			status: "removed",
			userId: "person-a",
		});
		await deliverWebPush(context, event);
		mocks.access.mockResolvedValueOnce({ allowed: false });
		await deliverWebPush(context, event);
		mocks.configs.mockResolvedValue([
			{
				key: "subscription:bad",
				value: { endpoint: "https://internal.example.test" },
			},
		]);
		await deliverWebPush(context, event);
		expect(fetch).not.toHaveBeenCalled();
	});
	it("removes expired provider subscriptions only in the recipient scope", async () => {
		vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 410 }));
		await deliverWebPush(context, event);
		expect(mocks.remove).toHaveBeenCalledWith(
			context.db,
			{ organizationId: "org-a", userId: "person-a" },
			"subscription:one",
		);
	});
	it("rejects SSRF destinations, credentials, ports and provider-looking suffixes", () => {
		const withCredentials = new URL("https://web.push.apple.com/a");
		withCredentials.username = "fixture-user";
		for (const endpoint of [
			"http://fcm.googleapis.com/a",
			"https://fcm.googleapis.com.evil.test/a",
			"https://127.0.0.1/a",
			withCredentials.href,
			"https://web.push.apple.com:8443/a",
		])
			expect(isPushEndpoint(endpoint)).toBe(false);
		expect(
			isPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/a"),
		).toBe(true);
	});
});
