import { expect, it } from "vite-plus/test";
import { projectTediSchedule } from "./os-schedule-inventory";

it("only shows a private guest reminder to its sender, including pre-upgrade reminders", () => {
	const tedi = { id: "tedi", name: "Tedi", displayName: null };
	const runtimeRow = {
		id: "reminder",
		callback: "onCronFire",
		sessionTarget: "workspace-reminder:sender-chat-hash",
		guestReminder: { userId: "sender", text: "Check the agenda" },
		message: "Private internal reminder prompt",
		source: "tool",
	};
	const sender = { userId: "sender", ownsTedi: false };
	expect(projectTediSchedule(runtimeRow, tedi, sender, false)).toEqual({
		id: "reminder",
		kind: "tedi",
		tediId: "tedi",
		name: "Check the agenda",
		source: "Tedi",
		enabled: true,
		cron: null,
		nextRunAt: null,
		canManage: true,
	});
	const tediOwner = { userId: "owner", ownsTedi: true };
	expect(projectTediSchedule(runtimeRow, tedi, tediOwner, false)).toBeNull();
	expect(projectTediSchedule(runtimeRow, tedi, null, true)).toBeNull();

	const legacy = { ...runtimeRow, guestReminder: undefined };
	expect(projectTediSchedule(legacy, tedi, sender, false)).toBeNull();
	const legacySender = {
		...sender,
		legacyTargets: new Set([legacy.sessionTarget]),
	};
	expect(projectTediSchedule(legacy, tedi, legacySender, false)).toMatchObject({
		name: "Reminder from chat",
		canManage: true,
	});
});
