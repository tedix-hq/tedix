import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	deliverWorkApprovalPush,
	deliverWorkAttemptStepPush,
	deliverWorkInteractionPush,
	extractChangedFilePath,
} from "./work-coding-push";
import type { BaseContext } from "../rpc/context";

const mocks = vi.hoisted(() => ({
	memberByUser: vi.fn(),
	memberByCanonical: vi.fn(),
	configs: vi.fn(),
	visible: vi.fn(),
	workItem: vi.fn(),
	send: vi.fn(),
}));

vi.mock("@tedix/db/queries/organization-members", () => ({
	getMemberByUserId: mocks.memberByUser,
	getMemberByCanonicalUserId: mocks.memberByCanonical,
}));
vi.mock("@tedix/db/queries/web-push", () => ({
	listPushConfigs: mocks.configs,
	hasVisiblePushConversation: mocks.visible,
}));
vi.mock("@tedix/db/queries/work-items/crud", () => ({
	getWorkItemById: mocks.workItem,
}));
vi.mock("./web-push", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./web-push")>();
	return {
		...actual,
		sendPushToDevices: mocks.send,
	};
});

const context = {
	db: {},
	env: {
		VAPID_PUBLIC_KEY: "public",
		VAPID_PRIVATE_KEY: "private",
		VAPID_SUBJECT: "mailto:operator@example.test",
	},
} as BaseContext;

const PROPOSAL_ID = "00000000-0000-4000-8000-000000000011";
const INTERACTION_ID = "00000000-0000-4000-8000-000000000022";
const WORK_ITEM_ID = "00000000-0000-4000-8000-000000000033";
const ATTEMPT_ID = "00000000-0000-4000-8000-000000000044";
const PROJECT_ID = "00000000-0000-4000-8000-000000000055";

beforeEach(() => {
	vi.clearAllMocks();
	mocks.memberByUser.mockResolvedValue({
		status: "active",
		userId: "user-1",
		descopeUserId: "descope-1",
	});
	mocks.memberByCanonical.mockResolvedValue(undefined);
	mocks.configs.mockResolvedValue([]);
	mocks.visible.mockResolvedValue(false);
	mocks.workItem.mockResolvedValue({ id: WORK_ITEM_ID, projectId: PROJECT_ID });
	mocks.send.mockResolvedValue(undefined);
});

describe("work-coding-push", () => {
	it("sends a private approval notification to the exact proposal URL and suppresses when visible", async () => {
		const sent = await deliverWorkApprovalPush(context, {
			id: PROPOSAL_ID,
			orgId: "org-1",
			approverType: "user",
			approverId: "user-1",
		});
		expect(sent).toBe(true);
		expect(mocks.send).toHaveBeenCalledWith(
			context,
			{ organizationId: "org-1", userId: "user-1" },
			expect.any(Object),
			{
				title: "Approval needed",
				body: "A decision is waiting for you in Tedix.",
				url: `/work?tab=needs-you&type=approvals&proposal=${PROPOSAL_ID}`,
				conversationId: `work-approval:${PROPOSAL_ID}`,
				tag: `work-approval:${PROPOSAL_ID}`,
			},
		);

		mocks.send.mockClear();
		mocks.visible.mockResolvedValueOnce(true);
		expect(
			await deliverWorkApprovalPush(context, {
				id: PROPOSAL_ID,
				orgId: "org-1",
				approverType: "user",
				approverId: "user-1",
			}),
		).toBe(false);
		expect(mocks.send).not.toHaveBeenCalled();
	});

	it("reopens bridged provider approvals directly and bypasses project mutes without leaking commands", async () => {
		mocks.configs.mockResolvedValue([
			{ value: { mutedProjectIds: [PROJECT_ID] } },
		]);
		const sent = await deliverWorkInteractionPush(context, {
			id: INTERACTION_ID,
			orgId: "org-1",
			workItemId: WORK_ITEM_ID,
			projectId: PROJECT_ID,
			targetType: "user",
			targetId: "user-1",
			metadata: {
				nativeProviderApproval: {
					version: 1,
					provider: "codex",
					workItemId: WORK_ITEM_ID,
					attemptId: ATTEMPT_ID,
					providerRequestId: "req-1",
					callbackToken: "00000000-0000-4000-8000-000000000066",
					method: "item/commandExecution/requestApproval",
					summary: "rm -rf /secret/token",
					expiresAt: "2026-12-01T00:00:00.000Z",
				},
			},
		});
		expect(sent).toBe(true);
		const payload = mocks.send.mock.calls[0]?.[3];
		expect(payload).toEqual({
			title: "Approval needed",
			body: "A coding approval is waiting for you in Tedix.",
			url: `/work/interactions/${INTERACTION_ID}`,
			conversationId: `work-interaction:${INTERACTION_ID}`,
			tag: `work-interaction:${INTERACTION_ID}`,
		});
		expect(JSON.stringify(payload)).not.toContain("secret");
		expect(JSON.stringify(payload)).not.toContain("rm -rf");
	});

	it("sends a private question notification to the exact interaction and respects project mute", async () => {
		const sent = await deliverWorkInteractionPush(context, {
			id: INTERACTION_ID,
			orgId: "org-1",
			workItemId: WORK_ITEM_ID,
			projectId: PROJECT_ID,
			targetType: "user",
			targetId: "user-1",
			metadata: {},
		});
		expect(sent).toBe(true);
		expect(mocks.send).toHaveBeenCalledWith(
			context,
			{ organizationId: "org-1", userId: "user-1" },
			expect.any(Object),
			{
				title: "Your input is needed",
				body: "Open Tedix to answer a coding question.",
				url: `/work/interactions/${INTERACTION_ID}`,
				conversationId: `work-interaction:${INTERACTION_ID}`,
				tag: `work-interaction:${INTERACTION_ID}`,
			},
		);

		mocks.send.mockClear();
		mocks.configs.mockResolvedValue([
			{ value: { mutedProjectIds: [PROJECT_ID] } },
		]);
		expect(
			await deliverWorkInteractionPush(context, {
				id: INTERACTION_ID,
				orgId: "org-1",
				workItemId: WORK_ITEM_ID,
				projectId: PROJECT_ID,
				targetType: "user",
				targetId: "user-1",
				metadata: {},
			}),
		).toBe(false);
		expect(mocks.send).not.toHaveBeenCalled();
	});

	it("sends a private changed-file notification to the exact Attempt and file without putting path in title/body", async () => {
		const sent = await deliverWorkAttemptStepPush(context, {
			workItem: {
				id: WORK_ITEM_ID,
				orgId: "org-1",
				projectId: PROJECT_ID,
				accountableOwnerType: "user",
				accountableOwnerId: "user-1",
			},
			attemptId: ATTEMPT_ID,
			steps: [
				{ kind: "file_change", text: "src/private-billing.ts, src/b.ts" },
			],
		});
		expect(sent).toBe(true);
		const payload = mocks.send.mock.calls[0]?.[3];
		expect(payload).toEqual({
			title: "Changes ready to review",
			body: "Open Tedix to review a changed file on this run.",
			url: `/work/items/${WORK_ITEM_ID}?attempt=${ATTEMPT_ID}&file=src%2Fprivate-billing.ts`,
			conversationId: `work-item:${WORK_ITEM_ID}`,
			tag: `work-attempt-file:${WORK_ITEM_ID}:${ATTEMPT_ID}`,
		});
		expect(payload.title).not.toContain("private-billing");
		expect(payload.body).not.toContain("private-billing");
	});

	it("rejects unsafe traversal paths in file_change steps", async () => {
		expect(extractChangedFilePath("../.env, /etc/passwd")).toBeNull();
		const sent = await deliverWorkAttemptStepPush(context, {
			workItem: {
				id: WORK_ITEM_ID,
				orgId: "org-1",
				projectId: PROJECT_ID,
				accountableOwnerType: "user",
				accountableOwnerId: "user-1",
			},
			attemptId: ATTEMPT_ID,
			steps: [{ kind: "file_change", text: "../.env" }],
		});
		expect(sent).toBe(false);
		expect(mocks.send).not.toHaveBeenCalled();
	});
});
