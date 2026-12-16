import {
	useInfiniteQuery,
	useMutation,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Label } from "@/components/kumo/label";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/kumo/select";
import { Switch } from "@/components/kumo/switch";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { ListEmpty, ListState } from "@/components/list-state";
import { useLoadRemainingPages } from "@/hooks/use-load-remaining-pages";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { installedAppsQueryOptions } from "@/lib/query-options/apps";
import { osQuery } from "@/lib/os-query-options";

export function ProviderIdentityProfiles({
	canChange,
}: {
	canChange: boolean;
}) {
	const client = useQueryClient();
	const profiles = useQuery(
		osQuery.mcpGovernance.listProviderIdentityProfiles.queryOptions(),
	);
	// Every installed app, read 100 at a time, so large organizations can
	// pick apps past the first page.
	const apps = useInfiniteQuery(installedAppsQueryOptions());
	useLoadRemainingPages(apps);
	const appOptions = useMemo(
		() => apps.data?.pages.flatMap((page) => page.data) ?? [],
		[apps.data],
	);
	const [rootAppId, setRootAppId] = useState("");
	const toolPreview = useQuery({
		...osQuery.mcpServer.previewToolScopes.queryOptions({
			input: { appId: rootAppId },
		}),
		enabled: rootAppId.length > 0,
	});
	const [mountedToolId, setMountedToolId] = useState("");
	const [probeMountedToolId, setProbeMountedToolId] = useState("");
	const [paths, setPaths] = useState("");
	const [safe, setSafe] = useState(false);
	const [open, setOpen] = useState(false);
	const [revokeOpen, setRevokeOpen] = useState(false);
	const [revokeTarget, setRevokeTarget] = useState<{
		id: string;
		label: string;
	} | null>(null);
	const prepare = useMutation({
		mutationFn: () =>
			osApi.mcpGovernance.prepareProviderIdentityProfile({
				rootAppId,
				mountedToolId,
				probeMountedToolId,
				selectors: paths.split("\n").map((path) => path.trim().split(".")),
			}),
	});
	const refresh = () =>
		client.invalidateQueries({
			queryKey: osQuery.mcpGovernance.listProviderIdentityProfiles.key({
				type: "query",
			}),
		});
	const create = useMutation({
		mutationFn: () =>
			osApi.mcpGovernance.createProviderIdentityProfile({
				preparationId: prepare.data!.preparationId,
				expectedProfileDigest: prepare.data!.profileDigest,
				safetyAttestation: "safe_empty_probe",
			}),
		onSuccess: async () => {
			prepare.reset();
			setSafe(false);
			setOpen(false);
			await refresh();
		},
	});
	const revoke = useMutation({
		mutationFn: (id: string) =>
			osApi.mcpGovernance.revokeProviderIdentityProfile({ id }),
		onSuccess: async () => {
			await refresh();
			setRevokeOpen(false);
		},
	});
	return (
		<section
			className="grid gap-3 border-t border-kumo-hairline px-4 py-3"
			aria-label="Account checks"
		>
			<Text
				as="h3"
				role="section"
				weight="semibold"
				tone="strong"
				className="m-0"
			>
				Account checks
			</Text>
			<Text as="p" role="label" tone="secondary">
				Define how to identify the account a connection uses. Saving a check
				does not run it or enable automatic approval.
			</Text>
			<ListState
				query={profiles}
				label="account checks"
				isEmpty={(profiles.data?.items.length ?? 0) === 0}
				rows={2}
				empty={
					<ListEmpty
						title="No account checks yet"
						description="Saved account checks appear here with the action they protect."
					/>
				}
			>
				<ul className="m-0 grid list-none gap-2 p-0">
					{(profiles.data?.items ?? []).map((item) => {
						const connectionLabel = `${item.mount.connectionScope} connection ${item.mount.connectionInstanceId ?? "selected at use"}`;
						const checkLabel = `${item.mount.mountedToolId} (${connectionLabel})`;
						return (
							<li
								key={item.id}
								className="grid gap-1 border-b border-kumo-hairline pb-2"
							>
								<span>
									{item.mount.mountedToolId} ·{" "}
									{item.revokedAt ? "Revoked" : "Reviewed"}
								</span>
								<Text as="span" role="label" tone="secondary">
									{item.mount.providerId}: check {item.profile.operation} ·
									fields{" "}
									{item.profile.selectors
										.map((path) => path.join("."))
										.join(", ")}{" "}
									· {item.mount.connectionScope} connection{" "}
									{item.mount.connectionInstanceId ?? "selected at use"}
								</Text>
								{canChange && !item.revokedAt ? (
									<Button
										size="sm"
										variant="ghost"
										aria-label={`Revoke account check for ${checkLabel}`}
										loading={revoke.isPending && revoke.variables === item.id}
										disabled={revoke.isPending}
										onClick={() => {
											revoke.reset();
											setRevokeTarget({ id: item.id, label: checkLabel });
											setRevokeOpen(true);
										}}
									>
										Revoke account check
									</Button>
								) : null}
							</li>
						);
					})}
				</ul>
			</ListState>
			<ConfirmDialog
				open={canChange && revokeOpen}
				onOpenChange={setRevokeOpen}
				title="Revoke account check?"
				description={`This permanently revokes the account check for ${revokeTarget?.label ?? ""}.`}
				confirmLabel="Revoke account check"
				pendingLabel="Revoking…"
				retryLabel="Try again"
				destructive
				isPending={revoke.isPending}
				error={revoke.error}
				onConfirm={() => {
					if (canChange && revokeTarget) revoke.mutate(revokeTarget.id);
				}}
			/>
			{canChange ? (
				<Sheet
					open={open}
					onOpenChange={(next) => {
						setOpen(next);
						if (!next) {
							prepare.reset();
							create.reset();
							setSafe(false);
						}
					}}
				>
					<Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
						Add account check
					</Button>
					<SheetContent size="lg">
						<SheetHeader>
							<SheetTitle>Add account check</SheetTitle>
							<SheetDescription>
								Choose the action and a safe check that identifies its account.
								Review the check before saving.
							</SheetDescription>
						</SheetHeader>
						<div className="grid gap-3 px-4 pb-6 sm:px-6">
							{apps.isError && (
								<LoadError
									title={
										appOptions.length > 0
											? "Some apps could not be loaded"
											: "Apps could not be loaded"
									}
									error={apps.error}
									onRetry={() =>
										apps.isFetchNextPageError
											? apps.fetchNextPage()
											: apps.refetch()
									}
									retrying={apps.isFetching}
								/>
							)}
							<Label>App</Label>
							<Select
								value={rootAppId}
								onValueChange={(next) => {
									setRootAppId(next ?? "");
									prepare.reset();
									setSafe(false);
								}}
							>
								<SelectTrigger aria-label="App for account check">
									<SelectValue placeholder="Choose an app">
										{rootAppId
											? (appOptions.find((app) => app.id === rootAppId)?.name ??
												"Selected app unavailable")
											: null}
									</SelectValue>
								</SelectTrigger>
								<SelectContent>
									{appOptions.map((app) => (
										<SelectItem key={app.id} value={app.id}>
											{app.name}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							{toolPreview.isError && (
								<LoadError
									title="Action suggestions could not be loaded"
									error={toolPreview.error}
									onRetry={toolPreview.refetch}
									retrying={toolPreview.isFetching}
								/>
							)}
							<Label htmlFor="identity-write-tool">Action to protect</Label>
							<Input
								id="identity-write-tool"
								aria-label="Action to protect"
								list="identity-tool-suggestions"
								value={mountedToolId}
								onChange={(event) => {
									setMountedToolId(event.target.value);
									prepare.reset();
									setSafe(false);
								}}
							/>
							<Label htmlFor="identity-probe-tool">Account check action</Label>
							<Input
								id="identity-probe-tool"
								aria-label="Account check action"
								list="identity-tool-suggestions"
								value={probeMountedToolId}
								onChange={(event) => {
									setProbeMountedToolId(event.target.value);
									prepare.reset();
									setSafe(false);
								}}
							/>
							<datalist id="identity-tool-suggestions">
								{Object.keys(toolPreview.data?.toolScopes ?? {}).map((name) => (
									<option key={name} value={name} />
								))}
							</datalist>
							<Label htmlFor="identity-paths">
								Fields that identify the account
							</Label>
							<Textarea
								id="identity-paths"
								value={paths}
								onChange={(event) => {
									setPaths(event.target.value);
									prepare.reset();
									setSafe(false);
								}}
								rows={3}
							/>
							<Text as="p" role="label" tone="secondary">
								Enter one field from the check's response per line. For a nested
								field, use a dot, for example workspace.id.
							</Text>
							<Button
								size="sm"
								disabled={
									!rootAppId ||
									!mountedToolId.trim() ||
									!probeMountedToolId.trim() ||
									!paths.trim() ||
									prepare.isPending
								}
								onClick={() => prepare.mutate()}
							>
								Review account check
							</Button>
							{prepare.data ? (
								<div className="grid gap-2">
									<Text as="p" role="label" tone="secondary">
										Review {prepare.data.mount.mountedToolId} with{" "}
										{prepare.data.probeMount.mountedToolId} on{" "}
										{prepare.data.mount.providerId}. The check calls{" "}
										{prepare.data.profile.operation} with no arguments and reads{" "}
										{prepare.data.profile.selectors
											.map((path) => path.join("."))
											.join(", ")}
										.
									</Text>
									<Label className="flex items-center gap-2">
										<Switch
											aria-label="I reviewed this exact check and it is safe to run with no arguments"
											checked={safe}
											onCheckedChange={setSafe}
										/>{" "}
										I reviewed this exact check and it is safe to run with no
										arguments.
									</Label>
									<Button
										size="sm"
										disabled={!safe || create.isPending}
										onClick={() => create.mutate()}
									>
										Save account check
									</Button>
								</div>
							) : null}
							{prepare.error || create.error ? (
								<Text as="p" role="label" tone="error" aria-live="polite">
									{prepare.error
										? errorMessage(
												prepare.error,
												"The account check could not be prepared.",
											)
										: errorMessage(
												create.error,
												"The account check could not be saved.",
											)}
								</Text>
							) : null}
						</div>
					</SheetContent>
				</Sheet>
			) : null}
		</section>
	);
}
