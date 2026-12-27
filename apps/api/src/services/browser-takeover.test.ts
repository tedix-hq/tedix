import { describe, expect, it } from "vite-plus/test";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import {
	browserTakeoverWakeRequest,
	isSameBrowserTakeover,
} from "./browser-takeover";

const approval = {
	id: "approval-1",
	tediId: "worker-1",
	orgId: "org-example",
	actionType: "browser.live_view_takeover",
	status: "approved",
	payload: {
		kind: "browser_live_view_takeover",
		sessionId: "browser-1",
		sessionKey: "console-task",
	},
} as TediApprovalRequest;
const tedi = { slug: "example-worker", organizationId: "org-example" };

describe("browser takeover continuation", () => {
	it.each(["pending", "cancelled", "rejected", "expired"])(
		"does not resume a %s takeover",
		(status) => {
			expect(
				browserTakeoverWakeRequest({ ...approval, status }, tedi, "tedix.test"),
			).toBeNull();
		},
	);
	it("does not send a workspace handoff into the tedi's Home session", () => {
		expect(
			browserTakeoverWakeRequest(
				{
					...approval,
					payload: {
						...approval.payload,
						workspaceBrowserKey: "workspace-browser",
					},
				},
				tedi,
				"tedix.test",
			),
		).toBeNull();
	});
	it("cannot wake another organization or guess a missing session", () => {
		expect(() =>
			browserTakeoverWakeRequest(
				approval,
				{ ...tedi, organizationId: "other-org" },
				"tedix.test",
			),
		).toThrow();
		expect(() =>
			browserTakeoverWakeRequest(
				{ ...approval, payload: { kind: "browser_live_view_takeover" } },
				tedi,
				"tedix.test",
			),
		).toThrow();
	});
});

describe("takeover replacement scope", () => {
	it("rejects other organizations, tedis, sessions and approval kinds", () => {
		for (const change of [
			{ orgId: "other-org" },
			{ tediId: "other-worker" },
			{ actionType: "deploy" },
			{ payload: { ...approval.payload, sessionId: "browser-2" } },
		]) {
			expect(isSameBrowserTakeover(approval, { ...approval, ...change })).toBe(
				false,
			);
		}
	});
});
