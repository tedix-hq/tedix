import type {
	OsCollaboratorLink,
	OsInviteSuggestion,
} from "@tedix/api-contract/schemas/os-collaborators";
import { expect, it } from "vite-plus/test";
import {
	collectInviteAddresses,
	inviteSourceWarnings,
	getFailedInviteInputs,
	resolveInviteTarget,
	resolveWorkspaceAccess,
} from "./workspace-access-state";

it("excludes inherited members even when pasted again, but keeps guests and private invites", () => {
	const member: OsInviteSuggestion = {
		principalKind: "user",
		userId: "kai",
		name: "Kai",
		email: "kai@example.test",
	};
	expect(collectInviteAddresses([member], "", "org")).toEqual({
		inherited: [member],
		inviteEmails: [],
	});
	expect(
		collectInviteAddresses(
			[member],
			"KAI@example.test, guest@example.test",
			"org",
		).inviteEmails,
	).toEqual(["guest@example.test"]);
	expect(collectInviteAddresses([member], "", "private").inviteEmails).toEqual([
		member.email,
	]);
});

it("keeps failed tedi invitations as chips and typed failures in the field", () => {
	const tedi: OsInviteSuggestion = {
		principalKind: "tedi",
		userId: "planner-id",
		name: "Planner",
		email: "planner@example.test",
	};
	const picked = [tedi];
	const typed = "person@example.test";
	expect(
		collectInviteAddresses(picked, `PLANNER-ID, ${typed}`, "org").inviteEmails,
	).toEqual([tedi.userId, typed]);
	expect(resolveInviteTarget(picked, tedi.userId)).toEqual({
		recipient: { tediId: tedi.userId },
		label: tedi.name,
	});
	expect(
		getFailedInviteInputs(picked, [
			{ email: tedi.userId, message: "Couldn't invite Planner." },
			{ email: typed, message: "Couldn't invite this person." },
		]),
	).toEqual({ keptChips: picked, email: typed });
});

it("shows public access ahead of a sign-in link and falls back when it is off", () => {
	const link: OsCollaboratorLink = {
		id: "11111111-1111-4111-8111-111111111111",
		role: "build",
		label: null,
		createdBy: {
			principalKind: "user",
			userId: "owner",
			name: null,
			email: null,
		},
		createdAt: "2026-01-01T00:00:00Z",
		canRevoke: true,
		canEdit: true,
	};
	const sharing = { role: "build" as const, links: [link] };
	expect(resolveWorkspaceAccess(sharing, true, "private", "").access).toBe(
		"public",
	);
	expect(resolveWorkspaceAccess(sharing, false, "private", "").access).toBe(
		"link:build",
	);
	expect(resolveWorkspaceAccess(undefined, false, "private", "").access).toBe(
		"restricted",
	);
});

it("separates directory members, unverified emails and agents before sharing mixed sources", () => {
	const picked: OsInviteSuggestion[] = [
		{
			principalKind: "user",
			userId: "1",
			name: "Kai",
			email: "kai@example.test",
		},
		{
			principalKind: "tedi",
			userId: "planner",
			name: "Planner",
			email: "agent@example.test",
		},
	];
	const { inviteEmails } = collectInviteAddresses(
		picked,
		"guest@example.test",
		"private",
	);
	const source = {
		id: "a",
		providerId: "gmail",
		name: "Inbox",
		personal: true,
		files: 1,
		apps: 0,
	};
	const notices = inviteSourceWarnings(picked, inviteEmails, [
		source,
		{ ...source, id: "b", name: "Team", personal: false },
	]);
	expect(notices).toEqual([
		expect.stringContaining("Inbox"),
		expect.stringContaining("Kai"),
		expect.stringContaining("guest@example.test"),
		expect.stringContaining("Planner"),
	]);
	expect(notices.join(" ")).not.toContain("agent@example.test");
	expect(inviteSourceWarnings(picked, inviteEmails, undefined)).toHaveLength(1);
	expect(inviteSourceWarnings(picked, inviteEmails, [])).toEqual([]);
});
