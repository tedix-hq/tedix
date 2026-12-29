import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SkillMoveCheckSchema } from "@tedix/api-contract/schemas/skill-move-schemas";
import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/kumo/dialog";
import { KumoSelect } from "@/components/kumo/select";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { skillMoveMutationOptions } from "@/lib/query-options/skills";
import { tediNamesQueryOptions } from "@/lib/query-options/tedis";
import { useCanManageTedis } from "@/lib/tedi-permissions";

const checkBadges = {
	pass: { label: "Passed", variant: "success" },
	warn: { label: "Warning", variant: "warning" },
	fail: { label: "Failed", variant: "error" },
} as const;

export function SkillMoveDialog({
	skillId,
	ownerId,
}: {
	skillId: string;
	/** The tedi that owns the skill now; null while every tedi shares it. */
	ownerId: string | null;
}) {
	const words = ownerId
		? {
				title: "Move to another tedi",
				description:
					"Check whether the destination tedi can take over this skill. Any schedule for the skill moves with it.",
				label: "Destination tedi",
				none: "There are no other active tedis to move this skill to.",
				ready: "Ready to move",
				confirm: "Move skill",
				pending: "Moving…",
				done: "Skill moved",
			}
		: {
				title: "Choose an owner",
				description:
					"The tedi you choose does this skill's scheduled runs. The skill then belongs to that tedi and is no longer shared with the others.",
				label: "Owner",
				none: "There are no active tedis yet. Create one under Team first.",
				ready: "Ready",
				confirm: "Set owner",
				pending: "Setting owner…",
				done: "Owner set. You can add a schedule now.",
			};
	const [open, setOpen] = useState(false);
	const [targetTediId, setTargetTediId] = useState<string | null>(null);
	const canManage = useCanManageTedis();
	const queryClient = useQueryClient();
	const roster = useQuery({ ...tediNamesQueryOptions(), enabled: open });
	const targets = (roster.data?.data ?? [])
		.filter((tedi) => tedi.status === "active" && tedi.id !== ownerId)
		.map((tedi) => ({ value: tedi.id, label: tedi.displayName ?? tedi.name }));
	const preview = useMutation(skillMoveMutationOptions());
	const move = useMutation({
		...skillMoveMutationOptions(),
		onSuccess: async (result) => {
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.skills() });
			setOpen(false);
			toast.success(
				result.schedule.after ? "Skill and schedule moved" : words.done,
			);
		},
	});

	const input =
		canManage &&
		targetTediId &&
		targets.some((target) => target.value === targetTediId)
			? { skillId, targetTediId }
			: null;
	const busy = preview.isPending || move.isPending;
	const ready =
		input &&
		preview.data?.status === "ready" &&
		preview.data.from.tediId === ownerId &&
		move.isIdle;
	const moveError = move.error as { data?: { checks?: unknown } } | null;
	const refusedChecks = SkillMoveCheckSchema.array().safeParse(
		moveError?.data?.checks,
	);
	const checks = move.isError ? refusedChecks.data : preview.data?.checks;

	function selectTarget(tediId: string | null) {
		setTargetTediId(tediId);
		preview.reset();
		move.reset();
	}

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (busy) return;
				if (next) selectTarget(null);
				setOpen(next);
			}}
		>
			<DialogTrigger
				render={<Button variant="outline" size="sm" />}
				disabled={!canManage}
				title={
					canManage
						? undefined
						: "Ask an organization owner or admin to move this skill."
				}
			>
				{words.title}
			</DialogTrigger>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{words.title}</DialogTitle>
					<DialogDescription>{words.description}</DialogDescription>
				</DialogHeader>
				<div className="grid gap-3">
					<KumoSelect<string>
						label={words.label}
						placeholder={roster.isPending ? "Loading tedis…" : "Choose a tedi"}
						value={targetTediId}
						items={targets}
						onValueChange={selectTarget}
						disabled={busy || targets.length === 0}
					>
						{targets.map((target) => (
							<KumoSelect.Option key={target.value} value={target.value}>
								{target.label}
							</KumoSelect.Option>
						))}
					</KumoSelect>
					{roster.isError ? (
						<div className="flex flex-wrap items-center gap-2">
							<Text role="body" tone="error">
								Could not load tedis.
							</Text>
							<Button
								size="sm"
								variant="outline"
								onClick={() => void roster.refetch()}
							>
								Try again
							</Button>
						</div>
					) : roster.isSuccess && targets.length === 0 ? (
						<Text role="body" tone="secondary">
							{words.none}
						</Text>
					) : null}
					{preview.isError || move.isError ? (
						<Alert variant="destructive">
							<AlertTitle>
								{move.isError
									? "Move could not be confirmed"
									: "Checks could not run"}
							</AlertTitle>
							<AlertDescription>
								{refusedChecks.success
									? "The checks changed. Resolve the failures and run the checks again."
									: errorMessage(move.error ?? preview.error)}
							</AlertDescription>
						</Alert>
					) : null}
					{checks ? (
						<div className="grid gap-2" aria-live="polite">
							<Text as="strong" role="label">
								{ready ? words.ready : "Checks"}
							</Text>
							<ul className="m-0 grid list-none gap-2 p-0">
								{checks.map((check) => {
									const badge = checkBadges[check.status];
									return (
										<li key={check.id} className="flex items-start gap-2">
											<Badge variant={badge.variant}>{badge.label}</Badge>
											<Text as="span" role="body" className="wrap-anywhere">
												{check.detail}
											</Text>
										</li>
									);
								})}
							</ul>
						</div>
					) : null}
				</div>
				<DialogFooter>
					<Button
						variant="outline"
						disabled={busy}
						onClick={() => setOpen(false)}
					>
						Cancel
					</Button>
					<Button
						variant="outline"
						disabled={!input || busy}
						onClick={() => {
							if (!input || busy) return;
							move.reset();
							preview.mutate({ ...input, dryRun: true });
						}}
					>
						{preview.isPending ? "Checking…" : "Run checks"}
					</Button>
					<Button
						disabled={!ready || busy}
						onClick={() => {
							if (input && ready && !busy)
								move.mutate({ ...input, dryRun: false });
						}}
					>
						{move.isPending ? words.pending : words.confirm}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
