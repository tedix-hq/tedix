import type { TediScheduleNotice } from "@tedix/api-contract/schemas/tedi-schedule-notice";
import { coreDb } from "@tedix/db/core-store/scope";
import { getMemberAccessByUserId } from "@tedix/db/queries/member-reads";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { openPersonChat, privateChatWorkspaceId } from "./person-chat";
import { deterministicUuid } from "./provisional-outcome-promotion";

export async function postTediScheduleNotice(
	env: CloudflareEnv,
	input: TediScheduleNotice,
) {
	const { organizationId, tediId, expiresAtMs, scheduleId, phase } = input;
	const db = coreDb(env);
	const tedi = await getTediByIdForOrganization(db, tediId, organizationId);
	if (
		!tedi?.ownerUserId ||
		tedi.retiredAt ||
		tedi.isolateAgentId !== input.isolateId
	)
		return;
	const personId = tedi.ownerUserId;
	if (
		(await getMemberAccessByUserId(db, organizationId, personId))?.status !==
		"active"
	)
		return;
	const stopped = phase === "stopped";
	const tediName = (tedi.displayName ?? tedi.name).slice(0, 100);
	const jobName = input.name.slice(0, 150);
	await openPersonChat(env, {
		organizationId,
		workspaceId: await privateChatWorkspaceId(
			{ db },
			{ organizationId, personId },
		),
		chatId: await deterministicUuid(
			JSON.stringify(["tedi-schedule", tediId, scheduleId, expiresAtMs, phase]),
		),
		personId,
		tediId: null,
		title: stopped ? "Repeating job stopped" : "Repeating job stops soon",
		notice: stopped
			? `“${jobName}”, a repeating job run by ${tediName}, has stopped.`
			: `“${jobName}” is a repeating job run by ${tediName}. ${input.stopNotice}. To extend it, open Schedules and choose Keep going.`,
		links: [{ label: "Open Schedules", href: "/skills?section=schedules" }],
	});
}
