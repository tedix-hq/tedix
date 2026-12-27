/**
 * Admin › Rules for tedis
 *
 * Lists the rule sets (policy packs) the organization can use and each pack's saved
 * versions. An admin can create a pack, publish an edited version of one,
 * and activate a version for one tedi: that tedi then
 * follows the version's rules. The API checks that the viewer may do this,
 * that the version is published and active, and that the tedi's current pin
 * has not changed since this page loaded.
 */

import { useQuery } from "@tanstack/react-query";
import type { PolicyPack } from "@tedix/api-contract/schemas/control-plane";
import { useState } from "react";
import { PolicyPackRevisions } from "@/components/admin-policy-pack-revisions";
import { PolicyPacksTable } from "@/components/admin-policy-packs-table";
import { ArchiveDefinitionDialog } from "@/components/archive-definition-button";
import { DefinitionRevisionDialog } from "@/components/definition-revision-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { osApi } from "@/lib/api";
import { policyPacksQueryOptions } from "@/lib/query-options/tedis";

export function AdminPolicyPacksPage() {
	const packs = useQuery(policyPacksQueryOptions());
	const [revision, setRevision] = useState<{
		open: boolean;
		publishing: PolicyPack | null;
	}>({ open: false, publishing: null });
	const { publishing } = revision;
	const [versionsPack, setVersionsPack] = useState<PolicyPack | null>(null);
	const [versionsOpen, setVersionsOpen] = useState(false);
	const [archivePack, setArchivePack] = useState<PolicyPack | null>(null);
	const [archiveOpen, setArchiveOpen] = useState(false);
	const [query, setQuery] = useState("");
	const all = packs.data?.data ?? [];
	const needle = query.trim().toLowerCase();
	const list = all.filter((pack) =>
		[pack.name, pack.description ?? "", pack.slug].some((value) =>
			value.toLowerCase().includes(needle),
		),
	);

	const rowActions = (pack: PolicyPack) => {
		const editable = pack.scope !== "system" && pack.status === "active";
		return (
			<>
				<DropdownMenuItem
					onClick={() => {
						setVersionsPack(pack);
						setVersionsOpen(true);
					}}
				>
					Show versions
				</DropdownMenuItem>
				{editable ? (
					<DropdownMenuItem
						onClick={() => setRevision({ open: true, publishing: pack })}
					>
						Publish version
					</DropdownMenuItem>
				) : null}
				{editable ? (
					<DropdownMenuItem
						onClick={() => {
							setArchivePack(pack);
							setArchiveOpen(true);
						}}
					>
						Archive
					</DropdownMenuItem>
				) : null}
			</>
		);
	};

	return (
		<PageShell
			width="bleed"
			title="Rules for tedis"
			description="A rule set decides what a tedi may do. Create a rule set, publish a new version when the rules change, and choose which version each tedi follows."
			actions={
				<Button onClick={() => setRevision({ open: true, publishing: null })}>
					Create a rule set
				</Button>
			}
		>
			<DefinitionRevisionDialog
				open={revision.open}
				noun="rule set"
				bodyLabel="Rules"
				current={
					publishing
						? {
								name: publishing.name,
								description: publishing.description,
								version: publishing.version,
								body: publishing.definition,
							}
						: undefined
				}
				onClose={() => setRevision((session) => ({ ...session, open: false }))}
				submit={(draft) => {
					if (publishing) {
						return osApi.controlPlane.publishPolicyPackRevision({
							id: publishing.id,
							expectedVersion: publishing.version,
							changeSummary: draft.changeSummary || undefined,
							name: draft.name,
							description: draft.description || null,
							definition: draft.body,
							status: draft.archive ? "archived" : undefined,
							acknowledgeDependents: draft.acknowledgeDependents,
						});
					}
					return osApi.controlPlane.createPolicyPack({
						name: draft.name,
						slug: draft.slug,
						description: draft.description || undefined,
						definition: draft.body,
					});
				}}
			/>
			<ArchiveDefinitionDialog
				open={archiveOpen}
				onOpenChange={setArchiveOpen}
				noun="rule set"
				name={archivePack?.name ?? ""}
				archive={(acknowledgeDependents) =>
					osApi.controlPlane.deletePolicyPack({
						id: archivePack?.id ?? "",
						acknowledgeDependents,
					})
				}
			/>
			<Sheet open={versionsOpen} onOpenChange={setVersionsOpen}>
				<SheetContent size="lg">
					<SheetHeader className="border-b border-kumo-line pe-16 sm:pe-16">
						<SheetTitle className="wrap-anywhere">
							{versionsPack?.name}
						</SheetTitle>
						<SheetDescription>
							Saved versions, newest first. Choose one for a tedi to follow.
						</SheetDescription>
					</SheetHeader>
					<div className="grid gap-3 px-4 py-4 sm:px-6 sm:py-5">
						{versionsPack ? <PolicyPackRevisions pack={versionsPack} /> : null}
					</div>
				</SheetContent>
			</Sheet>
			<ListLayout
				toolbar={
					<SearchInput
						aria-label="Search rule sets"
						placeholder="Search by name"
						value={query}
						onChange={(event) => setQuery(event.target.value)}
						containerClassName="w-full lg:max-w-md"
					/>
				}
			>
				{packs.isError && !packs.data ? (
					<LoadError
						title="Could not load the rule sets"
						error={packs.error}
						onRetry={() => void packs.refetch()}
						retrying={packs.isFetching}
					/>
				) : (
					<PolicyPacksTable
						packs={list}
						hasPacks={all.length > 0}
						isLoading={packs.isPending}
						rowActions={rowActions}
					/>
				)}
			</ListLayout>
		</PageShell>
	);
}
