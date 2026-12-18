import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Rule } from "@tedix/api-contract/schemas/rules";
import { Button } from "@/components/kumo/button";
import { Textarea } from "@/components/kumo/textarea";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";

function useRuleRefresh() {
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: osQuery.rules.list.key() }),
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
				placeholder="Write a rule in plain words, for example: Always include a link to the Work Item."
				value={text}
				onChange={(event) => setText(event.target.value)}
			/>
			<Text tone="secondary" role="caption">
				A team rule from a member waits for an owner or admin to approve it.
				Personal rules apply only to you.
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

/** Edit, retire, restore or approve one rule at the revision the page read. */
export function MemoryRuleActions({ rule }: { rule: Rule }) {
	const refresh = useRuleRefresh();
	const [text, setText] = useState(rule.text);
	const [editing, setEditing] = useState(false);
	const options = {
		onError: (error: unknown) =>
			toast.error("Could not change the rule", {
				description: errorMessage(
					error,
					"It may have changed, or approving needs an owner or admin. The list was reloaded.",
				),
			}),
		onSettled: () => refresh(),
	};
	const update = useMutation({
		...osQuery.rules.update.mutationOptions(),
		...options,
		onSuccess: () => {
			setEditing(false);
			toast.success("Rule updated");
		},
	});
	const retire = useMutation({
		...osQuery.rules.retire.mutationOptions(),
		...options,
		onSuccess: () => toast.success("Rule retired"),
	});
	const restore = useMutation({
		...osQuery.rules.restore.mutationOptions(),
		...options,
		onSuccess: () => toast.success("Rule restored"),
	});
	const approve = useMutation({
		...osQuery.rules.approve.mutationOptions(),
		...options,
		onSuccess: () => toast.success("Rule approved"),
	});
	const busy =
		update.isPending ||
		retire.isPending ||
		restore.isPending ||
		approve.isPending;
	const change = { ruleId: rule.id, expectedRevision: rule.revision };
	return (
		<div className="grid gap-3">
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
				{rule.state === "pending" && rule.scope === "organization" && (
					<Button disabled={busy} onClick={() => approve.mutate(change)}>
						Approve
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
		</div>
	);
}
