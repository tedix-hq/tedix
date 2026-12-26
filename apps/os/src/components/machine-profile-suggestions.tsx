import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import {
	machineGrantCommandParts,
	machinePermissionProfiles,
} from "@tedix/api-contract/schemas/machine-grants";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { absoluteTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { redactMachineApproval } from "./machine-approval-review";

type Evidence = { id: string; at: string; approved: boolean };
type Suggestion = {
	machine: string;
	folder: string;
	tediId: string;
	profileName: string;
	commands: string[];
	decisions: Map<string, Evidence>;
};

/** History exposes the full machine payload only to the designated computer owner. */
export function machineProfileSuggestions(
	approvals: readonly ApprovalRequest[],
) {
	const scopes = new Map<string, Suggestion>();
	for (const approval of approvals) {
		const { payload, resolvedAt } = approval;
		if (
			approval.actionType !== HOME_MACHINE_WRITE_ACTION ||
			payload.kind !== "home_machine_write" ||
			payload.redacted === true ||
			typeof payload.approverUserId !== "string" ||
			approval.resolvedBy !== `user:${payload.approverUserId}` ||
			!resolvedAt ||
			!(Date.parse(resolvedAt) < Date.parse(approval.expiresAt)) ||
			(approval.status !== "approved" && approval.status !== "rejected") ||
			!isRecord(payload.call) ||
			payload.call.tool !== "run_command"
		)
			continue;
		const { machine, input } = redactMachineApproval(
			payload.call,
		) as typeof payload.call;
		// Profile grants can name a machine folder. An approval bound to a workspace
		// or an unspecified location does not establish that folder scope.
		if (
			typeof machine !== "string" ||
			!machine ||
			machine === "[redacted]" ||
			!isRecord(input) ||
			typeof input.folder !== "string" ||
			!input.folder ||
			input.folder === "[redacted]" ||
			input.workspace !== undefined ||
			typeof input.command !== "string"
		)
			continue;
		const commands = [
			...new Set(
				machineGrantCommandParts(input.command) ?? [input.command.trim()],
			),
		].sort();
		const profile = machinePermissionProfiles.find((candidate) =>
			commands.every((command) =>
				candidate.rules.some(
					(rule) => rule.tool === "run_command" && rule.command === command,
				),
			),
		);
		if (!profile) continue;
		const key = JSON.stringify([
			approval.orgId,
			payload.approverUserId,
			approval.tediId,
			machine,
			input.folder,
			profile.revision,
			commands,
		]);
		const scope = scopes.get(key) ?? {
			machine,
			folder: input.folder,
			tediId: approval.tediId,
			profileName: profile.name,
			commands,
			decisions: new Map<string, Evidence>(),
		};
		scope.decisions.set(approval.id, {
			id: approval.id,
			at: resolvedAt,
			approved: approval.status === "approved",
		});
		scopes.set(key, scope);
	}
	return [...scopes.values()].flatMap(({ decisions, ...scope }) => {
		const evidence = [...decisions.values()].sort(
			(a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id),
		);
		return evidence.length >= 2 && evidence.every((item) => item.approved)
			? [{ ...scope, evidence }]
			: [];
	});
}

export function MachineProfileSuggestions({
	approvals,
}: {
	approvals: readonly ApprovalRequest[];
}) {
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	return machineProfileSuggestions(approvals).map((suggestion) => {
		const oldest = suggestion.evidence.at(-1)!;
		if (dismissed.has(oldest.id)) return null;
		return (
			<section
				aria-label="Suggested computer permissions"
				className="grid gap-2 border-b border-kumo-hairline px-4 py-3"
				key={oldest.id}
			>
				<Text as="h3" role="label">
					Review {suggestion.profileName}
				</Text>
				<Text as="p" role="body">
					You approved these exact checks {suggestion.evidence.length} times for
					this agent in {sanitizeUntrustedText(suggestion.folder)} on{" "}
					{sanitizeUntrustedText(suggestion.machine)}. If you choose to assign
					the profile, select only these checks and this folder.
				</Text>
				<ul className="m-0 ps-4 type-tedix-label">
					{suggestion.commands.map((command) => (
						<li key={command}>
							<code>{command}</code>
						</li>
					))}
				</ul>
				<Text as="p" role="caption" tone="secondary">
					Most recent approvals:{" "}
					{suggestion.evidence
						.slice(0, 3)
						.map((item) => absoluteTime(item.at))
						.join(" · ")}
				</Text>
				<div className="flex items-center gap-2">
					<Link href={`/team/${encodeURIComponent(suggestion.tediId)}`}>
						Open agent
					</Link>
					<Button
						size="sm"
						variant="ghost"
						onClick={() =>
							setDismissed(
								(current) =>
									new Set([
										...current,
										...suggestion.evidence.map((item) => item.id),
									]),
							)
						}
					>
						Dismiss suggestion
					</Button>
				</div>
			</section>
		);
	});
}
