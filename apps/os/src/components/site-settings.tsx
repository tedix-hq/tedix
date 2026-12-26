import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Collection, PageSection, SectionTitle } from "@/components/kumo/page";
import { TabsContent } from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { storeDeprovisionReceipt } from "@/components/site-delete-status";
import { TypedConfirmDialog } from "@/components/typed-confirm-dialog";
import { osSiteDeprovisionApi } from "@/lib/api";
import {
	siteDeprovisionPlanQueryOptions,
	siteDeprovisionStatusQueryOptions,
} from "@/lib/query-options/sites";
import type { useOsOperationalContext } from "@/lib/use-os-preferences";

const PART_NAMES: Record<string, string> = {
	site: "site record",
	authoring_app: "editor",
	gateway: "tool connection",
	durable_object: "content storage",
	media: "image storage",
	bundles: "published version",
	theme: "theme",
	sandbox: "build workspace",
	hostname: "address",
};

export function SiteSettings({
	siteId,
	name,
	slug,
	canManage,
	authority,
}: {
	siteId: string;
	name: string;
	slug: string;
	canManage: boolean;
	authority: ReturnType<typeof useOsOperationalContext>;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const plan = useQuery({
		...siteDeprovisionPlanQueryOptions(siteId),
		enabled: canManage,
	});
	const missing =
		plan.data?.dependencies.filter(
			(part) => part.status === "absent" && part.kind !== "mcp_app",
		) ?? [];
	const [healthOpen, setHealthOpen] = useState(false);
	const [deleteOpen, setDeleteOpen] = useState(false);
	const [dismissedMissing, setDismissedMissing] = useState(false);
	const deletion = useMutation({
		mutationFn: (confirmation: string) =>
			osSiteDeprovisionApi.sites.deprovision({ siteId, confirmation }),
		onSuccess: (result) => {
			storeDeprovisionReceipt({ ...result, name });
			setDeleteOpen(false);
			void navigate({ to: "/sites" });
		},
		onError: (error) => {
			if (error instanceof Error && /timed out/i.test(error.message)) {
				queryClient.removeQueries({
					queryKey: siteDeprovisionStatusQueryOptions(siteId).queryKey,
				});
				storeDeprovisionReceipt({
					operationId: "",
					siteId,
					slug,
					name,
					status: "checking",
					stage: "Checking request",
					deleted: [],
					errors: [],
				});
				setDeleteOpen(false);
				void navigate({ to: "/sites" });
			}
		},
	});
	return (
		<>
			<TabsContent value="settings">
				<PageSection className="gap-8">
					{canManage ? (
						<>
							<Collapsible
								open={healthOpen || (missing.length > 0 && !dismissedMissing)}
								onOpenChange={(open) => {
									setHealthOpen(open);
									if (!open) setDismissedMissing(true);
								}}
							>
								<CollapsibleDefaultTrigger>
									Health check
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent>
									{plan.isPending ? <ListSkeleton /> : null}
									{plan.isError ? (
										<LoadError
											title="Health check is unavailable"
											error={plan.error}
											retrying={plan.isFetching}
											onRetry={() => void plan.refetch()}
										/>
									) : null}
									{missing.length ? (
										<Collection>
											{missing.map((part) => (
												<li key={part.kind} className="px-4 py-3">
													The site's {PART_NAMES[part.kind] ?? part.kind} is
													missing.
												</li>
											))}
										</Collection>
									) : plan.isSuccess ? (
										<Text role="body" tone="secondary">
											No missing parts found.
										</Text>
									) : null}
								</CollapsibleDefaultContent>
							</Collapsible>
							<PageSection>
								<SectionTitle>Delete site</SectionTitle>
								<Text role="body" tone="secondary">
									Permanently delete this site and its content, images and
									versions. Connected tool apps are kept.
								</Text>
								<div>
									<Button
										variant="destructive"
										onClick={() => {
											deletion.reset();
											setDeleteOpen(true);
										}}
									>
										Delete site
									</Button>
								</div>
							</PageSection>
						</>
					) : authority.isPending ? (
						<ListSkeleton />
					) : authority.isError && !authority.data ? (
						<LoadError
							title="Permissions are unavailable"
							error={authority.error}
							retrying={authority.isFetching}
							onRetry={() => void authority.refetch()}
						/>
					) : (
						<Text role="body" tone="secondary">
							You need permission to manage this site's settings.
						</Text>
					)}
				</PageSection>
			</TabsContent>
			<TypedConfirmDialog
				open={deleteOpen}
				onOpenChange={setDeleteOpen}
				title={`Delete ${name}?`}
				description="This permanently deletes the site's content, images, versions and editor. Connected tool apps are kept."
				expectedName={slug}
				nameLabel="Site slug"
				confirmLabel="Delete site"
				pendingLabel="Deleting…"
				destructive
				isPending={deletion.isPending}
				error={deletion.error}
				onConfirm={(confirmation) => deletion.mutate(confirmation)}
			/>
		</>
	);
}
