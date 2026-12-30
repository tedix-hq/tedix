import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Fragment, useMemo, useState } from "react";
import { diffWords } from "@/lib/diff/diff-core";
import { KumoTabs } from "./kumo/tabs";
import type { Rule } from "@tedix/api-contract/schemas/rules";
import { lessonTriggerLines } from "@tedix/api-contract/utils/lesson-triggers";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Textarea } from "@/components/kumo/textarea";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

function useRuleRefresh() {
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: osQuery.rules.key() }),
			queryClient.invalidateQueries({
				queryKey: osQuery.agentTurnTriage.listLessons.key(),
			}),
		]);
}

/** Write a team or personal rule from plain text. */
export function MemoryRuleWriter() {
	const refresh = useRuleRefresh();
	const [text, setText] = useState("");
	const create = useMutation({
		...osQuery.rules.create.mutationOptions(),
		onError: (error) =>
			toast.error("Could not save the rule", {
				description: errorMessage(
					error,
					"Check your connection and try again.",
				),
			}),
		onSuccess: async (rule) => {
			setText("");
			toast.success(
				rule.state === "pending"
					? "Rule saved, waiting for approval"
					: "Rule saved",
			);
			await refresh();
		},
	});
	const blocked = text.trim() === "" || create.isPending;
	return (
		<form
			aria-label="Write a rule"
			className="grid gap-2"
			onSubmit={(event) => event.preventDefault()}
		>
			<Textarea
				aria-label="Rule text"
				placeholder="Write a rule in plain words, for example: Always include a link to the task."
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
			<Text tone="secondary" role="caption">
				A team rule from a member or an agent waits for an owner or admin to
				approve it. Personal rules apply only to you.
			</Text>
			<div className="flex flex-wrap gap-2">
				<Button
					disabled={blocked}
					onClick={() => create.mutate({ text, scope: "organization" })}
				>
					Add team rule
				</Button>
				<Button
					variant="secondary"
					disabled={blocked}
					onClick={() => create.mutate({ text, scope: "personal" })}
				>
					Add personal rule
				</Button>
			</div>
		</form>
	);
}

function TriggerLines({
	title,
	triggers,
}: {
	title: string;
	triggers: Rule["triggers"];
}) {
	return (
		<div className="grid gap-1">
			<Text weight="medium">{title}</Text>
			{lessonTriggerLines(triggers).map((line) => (
				<Text key={line} className="wrap-anywhere">
					{line}
				</Text>
			))}
		</div>
	);
}

function useRuleMutationOptions() {
	const refresh = useRuleRefresh();
	return {
		onError: (error: unknown) =>
			toast.error("Could not change the rule", {
				description: errorMessage(
					error,
					"It may have changed, or this needs an owner or admin. The list was reloaded.",
				),
			}),
		onSettled: () => refresh(),
	};
}

function useRuleDecisions(
	options: ReturnType<typeof useRuleMutationOptions>,
	retireMessage = "Rule retired",
) {
	const retire = useMutation({
		...osQuery.rules.retire.mutationOptions(),
		...options,
		onSuccess: () => toast.success(retireMessage),
	});
	const approve = useMutation({
		...osQuery.rules.approve.mutationOptions(),
		...options,
		onSuccess: () => toast.success("Rule approved"),
	});
	return { retire, approve };
}

export function PendingRuleActions({
	rule,
}: {
	rule: Pick<Rule, "id" | "revision">;
}) {
	const { retire, approve } = useRuleDecisions(
		useRuleMutationOptions(),
		"Rule declined",
	);
	const busy = retire.isPending || approve.isPending;
	const change = { ruleId: rule.id, expectedRevision: rule.revision };
	return (
		<div className="flex flex-wrap gap-2">
			<Button disabled={busy} onClick={() => approve.mutate(change)}>
				Approve
			</Button>
			<Button
				variant="secondary"
				disabled={busy}
				onClick={() => retire.mutate(change)}
			>
				Decline
			</Button>
		</div>
	);
}

function RuleComparison({
	current,
	proposed,
}: {
	current: string;
	proposed: string;
}) {
	const changes = useMemo(
		() => diffWords(current, proposed),
		[current, proposed],
	);
	const [view, setView] = useState("changes");
	const selected = !changes && view === "changes" ? "proposed" : view;
	return (
		<div className="grid min-w-0 gap-2">
			<Text weight="medium">Proposed wording</Text>
			<KumoTabs
				aria-label="Compare rule text"
				value={selected}
				onValueChange={setView}
				tabs={[
					...(changes ? [{ value: "changes", label: "Changes" }] : []),
					{ value: "proposed", label: "Proposed" },
					{ value: "current", label: "Current" },
				]}
			/>
			<Text className="whitespace-pre-wrap wrap-anywhere">
				{selected === "changes" && changes ? (
					<>
						{changes.original.map(({ from, to }, i) => {
							const added = changes.modified[i]!;
							return (
								<Fragment key={i}>
									{current.slice(changes.original[i - 1]?.to ?? 0, from)}
									{from < to && (
										<del className="bg-kumo-danger-tint line-through">
											{current.slice(from, to)}
										</del>
									)}
									{added.from < added.to && (
										<ins
											className={`bg-kumo-success-tint underline underline-offset-2 ${from < to ? "ms-1" : ""}`}
										>
											{proposed.slice(added.from, added.to)}
										</ins>
									)}
								</Fragment>
							);
						})}
						{current.slice(changes.original.at(-1)?.to ?? 0)}
					</>
				) : selected === "current" ? (
					current
				) : (
					proposed
				)}
			</Text>
		</div>
	);
}

/** Edit, retire, restore or approve one rule at the revision the page read. */
export function MemoryRuleActions({ rule }: { rule: Rule }) {
	const [text, setText] = useState(rule.text);
	const [editing, setEditing] = useState(false);
	const options = useRuleMutationOptions();
	const { retire, approve } = useRuleDecisions(options);
	const update = useMutation({
		...osQuery.rules.update.mutationOptions(),
		...options,
		onSuccess: (saved: Rule) => {
			setEditing(false);
			toast.success(
				saved.proposal && saved.proposal.text !== saved.text
					? "New text saved, waiting for approval"
					: "Rule updated",
			);
		},
	});
	const restore = useMutation({
		...osQuery.rules.restore.mutationOptions(),
		...options,
		onSuccess: () => toast.success("Rule restored"),
	});
	const busy =
		update.isPending ||
		retire.isPending ||
		restore.isPending ||
		approve.isPending;
	const newText = rule.proposal && rule.proposal.text !== rule.text;
	const change = { ruleId: rule.id, expectedRevision: rule.revision };
	const held = rule.held && rule.state === "active" && !rule.proposal;
	return (
		<div className="grid gap-3">
			{rule.held && (
				<Text tone="secondary">
					Held: its evidence no longer stands, so agents do not get this rule.
					{rule.scope === "organization"
						? " An owner or admin can bring it back."
						: " You can bring it back."}
				</Text>
			)}
			{rule.proposal && (
				<div className="grid gap-2">
					{newText && (
						<RuleComparison current={rule.text} proposed={rule.proposal.text} />
					)}
					{rule.proposal.triggers && (
						<>
							<TriggerLines
								title="New triggers, waiting for approval"
								triggers={rule.proposal.triggers}
							/>
							<TriggerLines title="Triggers in use" triggers={rule.triggers} />
						</>
					)}
					{rule.proposal.reason && (
						<Text tone="secondary">Why: {rule.proposal.reason}</Text>
					)}
					<Text tone="secondary" role="caption">
						The rule stays as it is until an owner or admin approves this
						change.
					</Text>
				</div>
			)}
			{editing && (
				<div className="grid gap-2">
					<Textarea
						aria-label="Edit rule text"
						value={text}
						onChange={(event) => setText(event.target.value)}
					/>
					<div className="flex gap-2">
						<Button
							disabled={busy || text.trim() === "" || text === rule.text}
							onClick={() => update.mutate({ ...change, text })}
						>
							Save changes
						</Button>
						<Button
							variant="secondary"
							disabled={busy}
							onClick={() => {
								setText(rule.text);
								setEditing(false);
							}}
						>
							Cancel
						</Button>
					</div>
				</div>
			)}
			<div className="flex flex-wrap gap-2">
				{rule.scope === "organization" &&
					(rule.proposal || rule.state === "pending") && (
						<Button disabled={busy} onClick={() => approve.mutate(change)}>
							{!rule.proposal
								? "Approve"
								: newText
									? rule.proposal.triggers
										? "Approve new text and triggers"
										: "Approve new text"
									: "Approve new triggers"}
						</Button>
					)}
				{held && (
					<Button
						disabled={busy}
						onClick={() =>
							rule.scope === "organization"
								? approve.mutate(change)
								: update.mutate({ ...change, text: rule.text })
						}
					>
						Bring back unchanged
					</Button>
				)}
				{rule.proposal && (
					<Button
						variant="secondary"
						disabled={busy}
						onClick={() => update.mutate({ ...change, text: rule.text })}
					>
						{rule.proposal.triggers ? "Keep current rule" : "Keep current text"}
					</Button>
				)}
				{rule.state === "retired" ? (
					<Button
						variant="secondary"
						disabled={busy}
						onClick={() => restore.mutate(change)}
					>
						Restore
					</Button>
				) : (
					<>
						{!editing && (
							<Button
								variant="secondary"
								disabled={busy}
								onClick={() => {
									setText(rule.text);
									setEditing(true);
								}}
							>
								Edit
							</Button>
						)}
						<Button
							variant="secondary"
							disabled={busy}
							onClick={() => retire.mutate(change)}
						>
							Retire
						</Button>
					</>
				)}
			</div>
			{/* Absent from a response older than this build. */}
			{!!rule.replacedProposals?.length && (
				<Collapsible>
					<CollapsibleDefaultTrigger className="min-h-11">
						Replaced or withdrawn proposals
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent keepMounted>
						<div className="grid gap-3 pt-2">
							{rule.replacedProposals.toReversed().map((entry, index) => (
								<div
									key={`${entry.replacedAt}:${index}`}
									className="grid gap-1 border-l border-kumo-line pl-4"
								>
									{entry.text !== null && (
										<Text className="whitespace-pre-wrap wrap-anywhere">
											{entry.text}
										</Text>
									)}
									{entry.triggers && (
										<TriggerLines title="Triggers" triggers={entry.triggers} />
									)}
									{entry.reason && (
										<Text tone="secondary">Why: {entry.reason}</Text>
									)}
									<Text role="caption" tone="secondary">
										Replaced {absoluteTime(entry.replacedAt)}
									</Text>
								</div>
							))}
						</div>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
		</div>
	);
}
