import { ShareField } from "./share-field";
import { shareErrorText } from "./share-status";
import { Button } from "@/components/kumo/button";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { osSharesQueryOptions } from "@/lib/query-options/workspaces";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type {
	OsShareFileRole,
	OsShareLink,
	OsShareRole,
} from "@tedix/api-contract/schemas/os-share-links";
import { useState } from "react";

export const ROLE_LABEL: Record<OsShareRole, string> = {
	viewer: "Can view",
	use: "Can use",
	edit: "Can edit",
	build: "Can build",
};

/** What one invited person may do with a file. */
export const FILE_ROLE_LABEL: Record<OsShareFileRole, string> = {
	view: "Can view",
	comment: "Can comment",
	edit: "Can edit",
};

const ROLE_VERB: Record<OsShareRole, string> = {
	viewer: "view",
	use: "use",
	edit: "edit",
	build: "build",
};

const ROLE_ORDER: readonly OsShareRole[] = ["viewer", "use", "edit", "build"];

const LIMIT_REASON_MAX = 1000;

/** What a link grants today: its role, or its ceiling when that is lower. */
export function effectiveShareRole(
	share: Pick<OsShareLink, "role" | "policyMaxRole">,
): OsShareRole {
	const ceiling = share.policyMaxRole;
	return ceiling && ROLE_ORDER.indexOf(ceiling) < ROLE_ORDER.indexOf(share.role)
		? ceiling
		: share.role;
}

/** The ceilings a link can take: its current role and everything below it. */
export function limitRoleOptions(
	share: Pick<OsShareLink, "role" | "policyMaxRole">,
): OsShareRole[] {
	return ROLE_ORDER.slice(0, ROLE_ORDER.indexOf(effectiveShareRole(share)) + 1);
}

/**
 * Why a ceiling request must not be sent, or null when it may be. The server
 * refuses the same requests; this stops them before the call.
 */
function limitAccessProblem(
	share: Pick<OsShareLink, "role" | "policyMaxRole">,
	maxRole: OsShareRole,
	reason: string,
): string | null {
	if (!limitRoleOptions(share).includes(maxRole))
		return `This link already allows no more than ${ROLE_LABEL[effectiveShareRole(share)].toLowerCase()}. A limit can lower access but never raise it.`;
	if (reason.trim().length === 0) return "Say why you are limiting this link.";
	if (reason.trim().length > LIMIT_REASON_MAX)
		return `Keep the reason under ${LIMIT_REASON_MAX} characters.`;
	return null;
}

function limitAccessNotice(
	maxRole: OsShareRole,
	revokedSessionCount: number,
): { title: string; description: string } {
	return {
		title: `Link limited to ${ROLE_LABEL[maxRole].toLowerCase()}`,
		description:
			revokedSessionCount === 0
				? "Nobody had it open."
				: `${revokedSessionCount} open ${
						revokedSessionCount === 1 ? "session was" : "sessions were"
					} ended. People open the link again at the lower level.`,
	};
}

/** Limiting a link is for authors; the server checks the same permissions. */
export function useCanLimitLinks(): boolean {
	const permissions: readonly string[] =
		useOsOperationalContext().data?.authority.permissions ?? [];
	return permissions.includes("os:author");
}

/** The ceiling and the reason it was set, on the link it applies to. */
export function LinkCeiling(props: {
	share: Pick<OsShareLink, "policyMaxRole" | "policyReason">;
	className?: string;
}) {
	if (!props.share.policyMaxRole) return null;
	return (
		<Text
			as="span"
			role="label"
			tone="warning"
			className={props.className ?? "m-0"}
			data-share-ceiling={props.share.policyMaxRole}
		>
			Limited to {ROLE_LABEL[props.share.policyMaxRole].toLowerCase()}:{" "}
			{props.share.policyReason}
		</Text>
	);
}

/**
 * Lowers one link's ceiling. Only roles at or below what the link allows now
 * are offered, and a reason is required. Existing sessions end, so the
 * notice says how many people were signed out of the link.
 */
export function LimitAccessForm(props: {
	share: OsShareLink;
	onDone: () => void;
}) {
	const { share } = props;
	const options = limitRoleOptions(share);
	const [maxRole, setMaxRole] = useState<OsShareRole>(
		options[Math.max(options.length - 2, 0)] ?? share.role,
	);
	const [reason, setReason] = useState("");
	const [problem, setProblem] = useState<string | null>(null);
	const queryClient = useQueryClient();
	const restrict = useMutation({
		mutationFn: () =>
			osApi.osShares.shares.restrict({
				shareId: share.id,
				maxRole,
				reason: reason.trim(),
			}),
		onSuccess: (result) => {
			const notice = limitAccessNotice(
				result.share.policyMaxRole ?? maxRole,
				result.revokedSessionCount,
			);
			toast.success(notice.title, { description: notice.description });
			props.onDone();
		},
		onSettled: () => {
			if (share.resourceType === "selection") return;
			void queryClient.invalidateQueries({
				queryKey: osSharesQueryOptions({
					resourceType: share.resourceType,
					resourceId: share.resourceId,
				}).queryKey,
			});
		},
	});
	const submit = () => {
		const refused = limitAccessProblem(share, maxRole, reason);
		setProblem(refused);
		if (!refused) restrict.mutate();
	};
	return (
		<Surface className="grid gap-3 p-3" data-share-limit-form>
			<Text as="h3" role="label" tone="strong" className="m-0">
				Limit access
			</Text>
			<ShareField as="div" label="People with the link can">
				<SegmentedControl
					ariaLabel="Highest access this link allows"
					fill
					value={maxRole}
					onValueChange={(role) => {
						setMaxRole(role);
						setProblem(null);
					}}
					options={options.map((role) => ({
						value: role,
						label: ROLE_LABEL[role].replace("Can ", ""),
					}))}
				/>
			</ShareField>
			<ShareField
				label="Reason"
				hint="Saved with the link. A limit can be lowered again but never raised, and it ends sessions open on this link now."
			>
				<Textarea
					value={reason}
					onChange={(event) => {
						setReason(event.target.value);
						setProblem(null);
					}}
					aria-label="Reason for limiting access"
					maxLength={LIMIT_REASON_MAX}
					rows={2}
					placeholder="For example: the review is over, view only from now on"
				/>
			</ShareField>
			{problem || restrict.isError ? (
				<Text role="label" tone="error" className="m-0" aria-live="polite">
					{problem ??
						shareErrorText(restrict.error, "Couldn't limit this link.")}
				</Text>
			) : null}
			<div className="flex flex-wrap gap-2">
				<Button
					size="sm"
					loading={restrict.isPending}
					disabled={restrict.isPending || reason.trim().length === 0}
					onClick={submit}
					data-share-limit-submit
				>
					Limit access
				</Button>
				<Button
					size="sm"
					variant="ghost"
					disabled={restrict.isPending}
					onClick={props.onDone}
				>
					Cancel
				</Button>
			</div>
		</Surface>
	);
}
