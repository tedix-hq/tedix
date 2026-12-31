import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { MemoryConsolidationSchema } from "@tedix/api-contract/schemas/memory-observations";
import type { BrowsedFact } from "@tedix/api-contract/schemas/memory-browser";
import type { Fact } from "@tedix/api-contract/schemas/memory-graph";
import { useState } from "react";
import { osApi } from "@/lib/api";
import { isAuthorizationError, isNotFoundError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import {
	outputIdFromHref,
	READ_ONLY_OUTPUT_VIEW,
} from "@/lib/output-navigation";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";
import { isUuidRouteParam } from "@/lib/route-params";
import { useCanManageTedis } from "@/lib/tedi-permissions";
import { absoluteTime } from "@/lib/time";
import { ConfirmDialog } from "./confirm-dialog";
import { Button } from "./kumo/button";
import { Text } from "./kumo/text";
import { Textarea } from "./kumo/textarea";
import { toast } from "./kumo/toast";

const sessionOf = (fact: Fact) => fact.sourceSessionId ?? "";
const isSummary = (fact: Fact) =>
	MemoryConsolidationSchema.safeParse(fact.metadata?.consolidation).success;
const hasDocumentSource = (fact: Fact) => fact.source?.startsWith("doc://");

/** Where a fact came from, in the words a person would use. */
export function factSource(fact: Fact): string {
	const session = sessionOf(fact);
	if (isSummary(fact)) return "Summary of other facts";
	if (hasDocumentSource(fact)) return "A document";
	if (session.startsWith("workspace:")) return "A chat";
	if (session.startsWith("agent:main:chat-")) return "A Home chat";
	if (session.startsWith("work:")) return "A task";
	if (session.startsWith("email:")) return "An email";
	if (session.includes(":cron:")) return "A schedule";
	const source = fact.source ?? "";
	if (source.startsWith("conversation://")) return "A chat";
	if (source.startsWith("skill://")) return "A workflow run";
	if (/^observation:/.test(source)) return "A tedi at work";
	if (!source || source === "session") return "Not recorded";
	return /^[a-z][a-z _-]*$/i.test(source)
		? source.replaceAll(/[_-]/g, " ")
		: "An outside source";
}

function whoCanRead(fact: BrowsedFact): string {
	if (fact.visibility === "workspace")
		return "Only people who can open the chat it came from. The tedi uses it only when it answers there or to them alone.";
	if (fact.visibility === "private")
		return fact.own
			? "Only you. Your personal tedi uses it when it answers you."
			: "Everyone in the organization. The tedi that learned it uses it.";
	return "Everyone in the organization, and every tedi.";
}

function OriginLink({ fact }: { fact: Fact }) {
	const [kind, id] = sessionOf(fact).split(":");
	const className = "underline underline-offset-2";
	if (kind === "workspace" && id)
		return (
			<Link
				to="/workspace/$workspaceId"
				params={{ workspaceId: id }}
				className={className}
			>
				Open the chat’s workspace
			</Link>
		);
	if (kind === "work" && id)
		return (
			<Link
				to="/work/items/$workItemId"
				params={{ workItemId: id }}
				className={className}
			>
				Open the task
			</Link>
		);
	return null;
}

function DocumentOrigin({ fact }: { fact: Fact }) {
	const [, id, revision] =
		fact.source?.match(/^doc:\/\/([^/?#]+)(?:\?revision=([1-9]\d*))?$/) ?? [];
	const outputId = isUuidRouteParam(id)
		? id.toLowerCase()
		: outputIdFromHref(fact.sourceUrl);
	const file = useQuery({
		...outputDetailQueryOptions(outputId ?? ""),
		enabled: outputId !== null,
		// A cached title does not prove the person still has access.
		refetchOnMount: "always",
		retry: false,
	});

	let source = <>No accessible source file was recorded.</>;
	if (outputId) {
		const output = file.data?.output;
		if (file.isPaused) {
			source = <>Could not check access to the source file.</>;
		} else if (!file.isFetchedAfterMount || file.isFetching) {
			source = <>Checking access to the source file…</>;
		} else if (file.isSuccess && output?.kind === "document") {
			source = (
				<>
					{output.title}.{" "}
					<Link
						to="/outputs/$outputId"
						params={{ outputId: output.id }}
						search={{ view: READ_ONLY_OUTPUT_VIEW }}
						className="underline underline-offset-2"
						aria-label={`Open current version of ${output.title}`}
					>
						Open current version
					</Link>
					.
				</>
			);
		} else if (file.isError) {
			source =
				isAuthorizationError(file.error) || isNotFoundError(file.error) ? (
					<>The recorded source file is unavailable to you.</>
				) : (
					<>Could not check access to the source file.</>
				);
		}
	}

	return (
		<>
			{source}{" "}
			{revision ? `Recorded revision: ${revision}.` : "Revision not recorded."}
		</>
	);
}

/** Where a fact came from, who can read it, and how to correct or delete it. */
export function FactOrigin({
	fact,
	onDeleted,
}: {
	fact: BrowsedFact;
	onDeleted: () => void;
}) {
	const canManage = useCanManageTedis();
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState<string | null>(null);
	const [deleting, setDeleting] = useState(false);
	const refresh = () =>
		queryClient.invalidateQueries({ queryKey: osQuery.memoryGraph.key() });
	const correct = useMutation({
		mutationFn: (content: string) =>
			osApi.memoryGraph.correct({ factId: fact.id, content }),
		onSuccess: async () => {
			setEditing(null);
			toast.success("Memory corrected");
			await refresh();
		},
	});
	const forget = useMutation({
		mutationFn: () => osApi.memoryGraph.forget({ factId: fact.id }),
		onSuccess: async () => {
			setDeleting(false);
			onDeleted();
			toast.success("Memory deleted");
			await refresh();
		},
	});
	const mayChange = fact.own || canManage;
	const text = editing?.trim() ?? "";
	const fromDocument = hasDocumentSource(fact) && !isSummary(fact);
	return (
		<div className="grid gap-3">
			<dl className="m-0 grid gap-2">
				<div>
					<Text as="dt" weight="medium">
						Where it came from
					</Text>
					<Text as="dd" tone="secondary" className="m-0 wrap-anywhere">
						{factSource(fact)},{" "}
						{fact.createdAt
							? absoluteTime(fact.createdAt)
							: "date not recorded"}
						{". "}
						{fromDocument ? (
							<DocumentOrigin key={fact.id} fact={fact} />
						) : (
							<OriginLink fact={fact} />
						)}
					</Text>
				</div>
				<div>
					<Text as="dt" weight="medium">
						Who can read it
					</Text>
					<Text as="dd" tone="secondary" className="m-0">
						{whoCanRead(fact)}
					</Text>
				</div>
			</dl>
			{isSummary(fact) ? (
				<Text tone="secondary">
					Tedix writes this summary again when its sources change. To change it,
					correct or delete the facts it is built from.
				</Text>
			) : mayChange ? (
				<div className="flex flex-wrap gap-2">
					<Button
						variant="outline"
						onClick={() => {
							correct.reset();
							setEditing(fact.content);
						}}
					>
						Correct
					</Button>
					<Button
						variant="outline"
						onClick={() => {
							forget.reset();
							setDeleting(true);
						}}
					>
						Delete
					</Button>
				</div>
			) : (
				<Text tone="secondary">
					To correct or delete this, ask an organization owner or admin.
				</Text>
			)}
			<ConfirmDialog
				open={editing !== null}
				onOpenChange={(open) => {
					if (!open) setEditing(null);
				}}
				title="Correct this memory"
				description={
					<>
						This replaces the saved wording. Earlier chat messages stay as they
						are.{" "}
						{canManage &&
						(fact.visibility === "org" || fact.visibility === "shared")
							? "To undo this change, find this memory in Brain and restore the version you want under Earlier versions."
							: "To change it back, choose Correct again and enter the earlier wording."}
					</>
				}
				confirmLabel="Save"
				pendingLabel="Saving…"
				retryLabel="Try again"
				isPending={correct.isPending}
				confirmDisabled={!text || text === fact.content.trim()}
				error={correct.error}
				onConfirm={() => correct.mutate(text)}
			>
				<Textarea
					aria-label="What Tedix should remember"
					value={editing ?? ""}
					maxLength={4000}
					onChange={(event) => setEditing(event.target.value)}
				/>
			</ConfirmDialog>
			<ConfirmDialog
				open={deleting}
				onOpenChange={setDeleting}
				title="Delete this memory?"
				description={
					<>
						Tedix erases these words and their earlier versions, and no tedi
						uses them again. This cannot be undone.
						<br />
						<br />
						The chat or task it came from stays, and so do decisions and notes
						that mention it. The same sentence is not learned again, but if
						somebody says it in other words, Tedix can learn it again.
					</>
				}
				confirmLabel="Delete"
				pendingLabel="Deleting…"
				retryLabel="Try again"
				destructive
				isPending={forget.isPending}
				error={forget.error}
				onConfirm={() => forget.mutate()}
			/>
		</div>
	);
}
