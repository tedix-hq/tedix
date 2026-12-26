import { useState } from "react";
import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { WorkGmailDraftSettingSchema } from "@tedix/api-contract/schemas/work-gmail-draft";
import { scopesGrantingConsent } from "@tedix/api-contract/utils/provider-capability-profiles";
import { accountLabel } from "./account-list-model";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { OsRouterLink } from "@/components/kumo/link-provider";
import {
	SectionDescription,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { KumoSelect } from "@/components/kumo/select";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { organizationDetailQueryOptions } from "@/lib/query-options/admin";
import { tediRosterPagesQueryOptions } from "@/lib/query-options/tedis";
import { workItemPagesQueryOptions } from "@/lib/query-options/work";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { gmailDraftContentDigest } from "@/lib/work-gmail-draft";

export default function WorkGmailDraftApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const context = useOsOperationalContext();
	if (context.isPending)
		return <SectionDescription aria-busy>Checking access…</SectionDescription>;
	if (context.isError)
		return (
			<Alert variant="destructive">
				<AlertDescription>
					Could not check access to Gmail test settings.
				</AlertDescription>
			</Alert>
		);
	if (
		context.data.organization.id !== organizationId ||
		context.data.authority.role !== "owner"
	)
		return (
			<SectionDescription>
				Only the organization owner can set up the Gmail test.
			</SectionDescription>
		);
	return <OwnerSettings organizationId={organizationId} />;
}

function OwnerSettings({ organizationId }: { organizationId: string }) {
	const cache = useQueryClient();
	const organization = useQuery(organizationDetailQueryOptions(organizationId));
	const work = useInfiniteQuery(
		workItemPagesQueryOptions({ disposition: "accepted" }),
	);
	const roster = useInfiniteQuery(tediRosterPagesQueryOptions(100));
	const inventory = useInfiniteQuery(
		osQuery.connections.getConnectionsOverview.infiniteOptions({
			input: (offset: number) => ({
				scope: "organization",
				providerTemplateId: "google-gmail",
				q: "",
				status: "all",
				limit: 100,
				offset,
			}),
			initialPageParam: 0,
			getNextPageParam: (page, _pages, offset) =>
				page.hasMore ? offset + page.rows.length : undefined,
			retry: false,
		}),
	);
	const [workId, setWorkId] = useState("");
	const [chosenTedi, setChosenTedi] = useState("");
	const [accountId, setAccountId] = useState("");
	const [subject, setSubject] = useState("");
	const [body, setBody] = useState("");
	const items = work.data?.pages.flatMap((page) => page.data) ?? [];
	const tedis = roster.data?.pages.flatMap((page) => page.data) ?? [];
	const selectedWork = items.find((item) => item.id === workId);
	const assignedTedi =
		selectedWork?.executorType === "tedi" && selectedWork.executorId !== "tedi"
			? selectedWork.executorId
			: null;
	const tediId = assignedTedi || chosenTedi;
	const pages =
		inventory.data?.pages.filter(
			(page) => page.organizationId === organizationId,
		) ?? [];
	const named = pages
		.flatMap((page) => page.rows)
		.filter((row) => row.scope === "tenant" && row.connectionInstanceId);
	const accounts = named.filter(
		(row) =>
			row.allowedResources == null &&
			row.connection?.status === "connected" &&
			scopesGrantingConsent("google-gmail-compose", row.connection.scopes)
				.length > 0,
	);
	const account = accounts.find(
		(row) => row.connectionInstanceId === accountId,
	);
	const current = WorkGmailDraftSettingSchema.safeParse(
		organization.data?.metadata?.workGmailDraft,
	).data;
	const update = useMutation({
		mutationFn: async (action: "save" | "clear") => {
			let setting = null;
			if (action === "save") {
				if (!selectedWork || !account?.connectionInstanceId || !tediId)
					throw new Error("Choose a Work Item, tedi and account.");
				setting = WorkGmailDraftSettingSchema.parse({
					workItemId: selectedWork.id,
					tediId,
					providerAppId: account.provider.appId,
					connectionInstanceId: account.connectionInstanceId,
					contentDigest: await gmailDraftContentDigest(subject, body),
				});
			}
			return osApi.organizations.update({
				organizationId,
				metadata: { workGmailDraft: setting },
			});
		},
		onSuccess: async (updated) => {
			cache.setQueryData(
				organizationDetailQueryOptions(organizationId).queryKey,
				updated,
			);
			await cache.invalidateQueries({ queryKey: osQuery.organizations.key() });
		},
	});
	const lookupError = work.error || roster.error || inventory.error;
	return (
		<SettingsSection
			aria-label="One-draft Gmail test"
			heading="One-draft Gmail test"
			description="Choose the exact draft a tedi may request. Saving this setting creates no draft. The Work owner still has to approve it."
		>
			<SettingsSectionContent className="grid gap-4 text-kumo-subtle type-tedix-body [&>button]:justify-self-start">
				{organization.isError ? (
					<Alert variant="destructive">
						<AlertDescription>
							Could not read the current setting.
						</AlertDescription>
					</Alert>
				) : organization.isPending ? (
					<p aria-busy="true">Reading the current setting…</p>
				) : current ? (
					<>
						<p>
							Current test:{" "}
							{items.find((item) => item.id === current.workItemId)?.title ??
								current.workItemId}{" "}
							·{" "}
							{tedis.find((tedi) => tedi.id === current.tediId)?.name ??
								current.tediId}{" "}
							·{" "}
							{named.find(
								(row) =>
									row.connectionInstanceId === current.connectionInstanceId,
							)?.instanceLabel ?? current.connectionInstanceId}
						</p>
						<p className="break-all">
							Text fingerprint: {current.contentDigest}. The subject and body
							are not stored here.
						</p>
						<Button
							variant="secondary"
							disabled={update.isPending}
							onClick={() => update.mutate("clear")}
						>
							Clear test
						</Button>
					</>
				) : (
					<p>No test is set.</p>
				)}
				{lookupError && (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(lookupError, "Could not load the test choices.")}
						</AlertDescription>
					</Alert>
				)}
				{inventory.isPending && (
					<p aria-busy="true">Checking organization Gmail accounts…</p>
				)}
				{inventory.isSuccess && !accounts.length && (
					<p>
						{named.length
							? "No verified mailbox on this list is ready for the test. It needs Gmail compose access and no resource restrictions."
							: pages[0]?.verificationComplete && !inventory.hasNextPage
								? "There is no named organization Gmail account. Personal accounts cannot be used for this test."
								: "The list of organization Gmail accounts could not be fully verified."}
					</p>
				)}
				<Button
					size="sm"
					variant="outline"
					render={
						<OsRouterLink to="/admin/connections" search={{ q: "Gmail" }} />
					}
					className="justify-self-start"
				>
					Add an account in Organization connections
				</Button>
				<KumoSelect
					className="type-tedix-body"
					label="Work Item"
					placeholder="Choose accepted Work"
					value={workId || null}
					items={items.map((item) => ({ value: item.id, label: item.title }))}
					onValueChange={(id) => {
						setWorkId(id ?? "");
						setChosenTedi("");
					}}
				/>
				{selectedWork &&
					(selectedWork.accountableOwnerType !== "user" ||
						!selectedWork.accountableOwnerId) && (
						<p>
							This Work Item needs a human owner before its tedi can request a
							draft.
						</p>
					)}
				{work.hasNextPage && (
					<Button
						size="sm"
						variant="outline"
						disabled={work.isFetchingNextPage}
						onClick={() => void work.fetchNextPage()}
					>
						More Work Items
					</Button>
				)}
				<KumoSelect
					className="type-tedix-body"
					label="Tedi"
					placeholder="Choose a tedi"
					value={tediId || null}
					disabled={!!assignedTedi}
					items={tedis.map((tedi) => ({
						value: tedi.id,
						label: tedi.displayName || tedi.name,
					}))}
					onValueChange={(id) => setChosenTedi(id ?? "")}
				/>
				{roster.hasNextPage && (
					<Button
						size="sm"
						variant="outline"
						disabled={roster.isFetchingNextPage}
						onClick={() => void roster.fetchNextPage()}
					>
						More tedis
					</Button>
				)}
				<KumoSelect
					className="type-tedix-body"
					label="Organization Gmail account"
					placeholder="Choose a test mailbox"
					value={accountId || null}
					items={accounts.map((row) => ({
						value: row.connectionInstanceId!,
						label: accountLabel(row),
					}))}
					onValueChange={(id) => setAccountId(id ?? "")}
				/>
				{inventory.hasNextPage && (
					<Button
						size="sm"
						variant="outline"
						disabled={inventory.isFetchingNextPage}
						onClick={() => void inventory.fetchNextPage()}
					>
						More accounts
					</Button>
				)}
				<Input
					label="Exact subject"
					value={subject}
					maxLength={200}
					onChange={(event) => setSubject(event.target.value)}
				/>
				<Textarea
					label="Exact body"
					value={body}
					maxLength={2000}
					onChange={(event) => setBody(event.target.value)}
				/>
				<Button
					disabled={
						!organization.isSuccess ||
						!!lookupError ||
						!selectedWork ||
						!tediId ||
						!account ||
						!subject ||
						!body ||
						update.isPending
					}
					onClick={() => update.mutate("save")}
				>
					Save test
				</Button>
				{update.isSuccess && (
					<p role="status">
						{update.variables === "clear" ? "Test cleared." : "Test saved."}
					</p>
				)}
				{update.isError && (
					<Alert variant="destructive">
						<AlertDescription>
							{errorMessage(
								update.error,
								"The test setting could not be changed.",
							)}
						</AlertDescription>
					</Alert>
				)}
			</SettingsSectionContent>
		</SettingsSection>
	);
}
