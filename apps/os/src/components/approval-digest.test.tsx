import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import {
	deckAsk,
	isUrgentRuntimeApproval,
} from "@tedix/api-contract/utils/deck-ask";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";
import {
	groupApprovalItems,
	partitionApprovalDigest,
} from "./approval-inbox-filters";
import type { ApprovalListItem } from "./approval-inbox-items";
import {
	MachineProfileSuggestions,
	machineProfileSuggestions,
} from "./machine-profile-suggestions";

const now = new Date("2026-12-20T09:00:00Z");
const soon = "2026-12-20T09:01:00Z";

it("groups requests by identity, keeps urgent and directly opened requests out of the digest, and removes expired ones", () => {
	const item = (
		id: string,
		agent: string,
		overrides: Partial<ApprovalListItem> = {},
	) =>
		({
			key: id,
			tedi: { id: agent, name: "Scout" },
			expiresAt: soon,
			target: { plane: "runtime", approvalId: id },
			...overrides,
		}) as ApprovalListItem;
	const rows = [
		item("a", "agent-1"),
		item("b", "agent-1"),
		item("c", "agent-2"),
		item("urgent", "agent-2", { urgent: true, expiresAt: null }),
		item("expired", "agent-1", { urgent: true, expiresAt: now.toISOString() }),
		item("direct", "agent-1"),
	];
	const digest = partitionApprovalDigest(rows, now.getTime(), "direct");
	expect(digest.urgent.map((row) => row.key)).toEqual(["urgent", "direct"]);
	expect(
		groupApprovalItems(digest.routine).map((group) =>
			group.items.map((row) => row.key),
		),
	).toEqual([["a", "b"], ["c"]]);
});

it("keeps decision expiry out of priority while preserving the enforcement window", () => {
	const card = {
		kind: "approval",
		runtimeApproval: {
			expiresAt: soon,
			review: { intent: "tool_write" },
			payload: {},
		},
	};
	expect(isUrgentRuntimeApproval(card.runtimeApproval)).toBe(false);
	expect(
		isUrgentRuntimeApproval({
			review: { intent: "browser_takeover" },
			payload: {},
		}),
	).toBe(true);
	expect(deckAsk(card, now)).toMatchObject({
		deadline: null,
		actionable: true,
	});
	expect(deckAsk(card, new Date(soon))).toMatchObject({
		overdue: false,
		actionable: false,
		expired: true,
	});
});

const decision = (id: string, overrides: Partial<ApprovalRequest> = {}) =>
	({
		id,
		actionType: HOME_MACHINE_WRITE_ACTION,
		orgId: "org",
		tediId: "agent-1",
		status: "approved",
		resolvedBy: "user:owner",
		resolvedAt: now.toISOString(),
		expiresAt: soon,
		payload: {
			kind: "home_machine_write",
			approverUserId: "owner",
			call: {
				machine: "Mac",
				tool: "run_command",
				input: {
					folder: "Repo",
					command: "pwd && git status --short",
					token: "fixture-private-value",
				},
			},
		},
		...overrides,
	}) as ApprovalRequest;

it("suggests only exact configured rules from repeated in-window owner decisions in the same scope", () => {
	const first = decision("a");
	const second = decision("b");
	expect(machineProfileSuggestions([first, first])).toEqual([]);
	for (const unqualified of [
		decision("c", { status: "pending" }),
		decision("c", { resolvedBy: "policy" }),
		decision("c", { resolvedBy: "user:another" }),
		decision("c", { resolvedAt: soon }),
		decision("c", { orgId: "other-org" }),
		decision("c", { payload: { ...second.payload, redacted: true } }),
		decision("c", { tediId: "another-agent" }),
		decision("c", {
			payload: {
				...second.payload,
				call: {
					machine: "Mac",
					tool: "run_command",
					input: { folder: "Other", command: "pwd && git status --short" },
				},
			},
		}),
	])
		expect(machineProfileSuggestions([first, unqualified])).toEqual([]);
	const unsupported = decision("c", {
		payload: {
			...second.payload,
			call: {
				machine: "Mac",
				tool: "run_command",
				input: { folder: "Repo", command: "pwd | head" },
			},
		},
	});
	expect(
		machineProfileSuggestions([unsupported, { ...unsupported, id: "d" }]),
	).toEqual([]);
	expect(
		machineProfileSuggestions([
			first,
			second,
			decision("c", { status: "rejected" }),
		]),
	).toEqual([]);
	expect(machineProfileSuggestions([first, second])).toMatchObject([
		{
			commands: ["git status --short", "pwd"],
			machine: "Mac",
			folder: "Repo",
			evidence: [{ id: "a" }, { id: "b" }],
		},
	]);
	const markup = renderToStaticMarkup(
		<MachineProfileSuggestions approvals={[first, second]} />,
	);
	expect(markup).toContain("git status --short");
	expect(markup).not.toContain("fixture-private-value");
	expect(markup).not.toContain("git rev-parse HEAD");
});
