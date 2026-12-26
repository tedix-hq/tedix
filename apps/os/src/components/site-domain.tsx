import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { FormInput } from "@/components/forms/form-input";
import {
	Alert,
	AlertTitle,
	AlertDescription,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	Card,
	CardHeader,
	CardTitle,
	CardDescription,
	CardContent,
} from "@/components/kumo/card";
import { FormField } from "@/components/kumo/forms/form-field";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListSkeleton } from "@/components/list-skeleton";
import { customDomainSchema } from "@/components/custom-domain-schema";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { sitesQueryOptions } from "@/lib/query-options/sites";
import { DomainClaimPanel } from "./site-domain-claim-panel";

export function CmsDomainManager({
	siteId,
	canConnect,
	currentAddress,
}: {
	siteId: string;
	canConnect: boolean;
	currentAddress?: string;
}) {
	const queryClient = useQueryClient();
	const [removeTarget, setRemoveTarget] = useState<{
		claimId: string;
		hostname: string;
	} | null>(null);
	const domainOptions = osQuery.sites.getCmsDomain.queryOptions({
		input: { siteId },
	});
	const domain = useQuery(domainOptions);
	const claim = domain.data;
	const redirectOptions = osQuery.sites.getCmsDomain.queryOptions({
		input: { siteId, redirectToApex: true },
	});
	const activePrimary = claim?.status === "active";
	const redirect = useQuery({ ...redirectOptions, enabled: activePrimary });
	const redirectClaim = redirect.data;
	const showRedirect = activePrimary && (claim?.isZoneApex || !!redirectClaim);
	const refreshDomain = () => {
		void queryClient.invalidateQueries({ queryKey: domainOptions.queryKey });
		void queryClient.invalidateQueries({ queryKey: redirectOptions.queryKey });
		void queryClient.invalidateQueries(sitesQueryOptions());
	};
	const begin = useMutation({
		mutationFn: (nextHostname: string) =>
			osApi.sites.beginCmsDomain({ siteId, hostname: nextHostname }),
		onSuccess: () => {
			form.reset({ hostname: "" });
			refreshDomain();
			toast.success(
				"Domain claim created. Add the DNS records below, then verify.",
			);
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not start domain setup.")),
	});
	const form = useZodForm({
		schema: customDomainSchema,
		defaultValues: { hostname: "" },
		onSubmit: ({ value }) => {
			begin.mutate(value.hostname);
		},
	});
	const beginRedirect = useMutation({
		mutationFn: (apexHostname: string) =>
			osApi.sites.beginCmsDomain({
				siteId,
				hostname: `www.${apexHostname}`,
				redirectToApex: true,
			}),
		onSuccess: () => {
			refreshDomain();
			toast.success("www claim created. Add its DNS records, then verify.");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not start www setup.")),
	});
	const verify = useMutation({
		mutationFn: (claimId: string) =>
			osApi.sites.verifyCmsDomain({ siteId, claimId }),
		onSuccess: () => {
			refreshDomain();
			toast.success("Domain verification checked. Review the status below.");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Domain verification failed.")),
	});
	const remove = useMutation({
		mutationFn: (claimId: string) =>
			osApi.sites.removeCmsDomain({ siteId, claimId }),
		onSuccess: () => {
			setRemoveTarget(null);
			refreshDomain();
			toast.success("Custom domain removal started.");
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not remove the domain.")),
	});

	return (
		<Card className="mt-4">
			<CardHeader>
				<CardTitle>Custom domain</CardTitle>
				<CardDescription>
					{canConnect
						? "Connect a hostname you control to this website. Add the DNS records before verifying ownership."
						: "Inspect the site's current custom-domain claim and remove it if needed."}
				</CardDescription>
			</CardHeader>
			<CardContent className="space-y-4">
				{!canConnect ? (
					<Alert>
						<AlertTitle>Custom domains are unavailable on this plan</AlertTitle>
						<AlertDescription>
							You can still manage and remove an existing domain. Change the
							plan to connect or replace one.
						</AlertDescription>
					</Alert>
				) : null}
				{domain.isPending ? <ListSkeleton /> : null}
				{domain.isError ? (
					<LoadError
						title="Domain status is unavailable"
						error={domain.error}
						onRetry={() => {
							void domain.refetch();
						}}
						retrying={domain.isFetching}
					/>
				) : null}
				{claim ? (
					<div className="space-y-3">
						<DomainClaimPanel
							claim={claim}
							canConnect={canConnect}
							verifying={verify.isPending}
							onVerify={(claimId) => verify.mutate(claimId)}
							onRefresh={() => void domain.refetch()}
							onRemove={setRemoveTarget}
						/>
						{showRedirect ? (
							<div className="space-y-3 border-kumo-hairline border-t pt-4">
								<Text as="p" role="body" className="font-medium">
									www redirect to {claim.hostname}
								</Text>
								{redirect.isPending ? <ListSkeleton /> : null}
								{redirect.isError ? (
									<LoadError
										title="www status is unavailable"
										error={redirect.error}
										onRetry={() => {
											void redirect.refetch();
										}}
										retrying={redirect.isFetching}
									/>
								) : null}
								{redirectClaim ? (
									<DomainClaimPanel
										claim={redirectClaim}
										redirectTo={claim.hostname}
										canConnect={canConnect}
										verifying={verify.isPending}
										onVerify={(claimId) => verify.mutate(claimId)}
										onRefresh={() => void redirect.refetch()}
										onRemove={setRemoveTarget}
									/>
								) : redirect.isSuccess ? (
									<div className="space-y-2">
										<Text as="p" role="body" tone="secondary">
											Connect www to redirect visitors to the root domain over
											HTTPS.
										</Text>
										{canConnect ? (
											<Button
												size="sm"
												disabled={beginRedirect.isPending}
												onClick={() => beginRedirect.mutate(claim.hostname)}
											>
												{beginRedirect.isPending
													? "Starting…"
													: "Connect www redirect"}
											</Button>
										) : null}
									</div>
								) : null}
							</div>
						) : null}
					</div>
				) : domain.isSuccess ? (
					<Text as="p" role="body" tone="secondary">
						{currentAddress
							? `Working at ${currentAddress}`
							: "No custom domain is connected."}
					</Text>
				) : null}
				{canConnect && domain.isSuccess ? (
					<form
						className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_auto]"
						onSubmit={(event) => {
							event.preventDefault();
							void form.handleSubmit();
						}}
					>
						<FormField
							form={form}
							name="hostname"
							label={claim ? "Replace with another hostname" : "Hostname"}
						>
							{(field, meta) => (
								<FormInput
									field={field}
									{...meta}
									maxLength={253}
									placeholder="example.com"
									disabled={begin.isPending || claim?.status === "removing"}
								/>
							)}
						</FormField>
						<Button
							type="submit"
							className="self-end"
							disabled={begin.isPending || claim?.status === "removing"}
						>
							{begin.isPending
								? "Starting…"
								: claim
									? "Replace domain"
									: "Connect domain"}
						</Button>
					</form>
				) : null}
				<ConfirmDialog
					open={removeTarget !== null}
					onOpenChange={(open) => {
						if (!open) setRemoveTarget(null);
					}}
					title={`Remove ${removeTarget?.hostname ?? ""}?`}
					description={
						removeTarget?.hostname === claim?.hostname
							? "When removal finishes, the site's built-in address becomes canonical. Update your DNS afterward."
							: "When removal finishes, www stops redirecting. Update your DNS afterward."
					}
					confirmLabel="Remove domain"
					pendingLabel="Removing…"
					destructive
					isPending={remove.isPending}
					confirmDisabled={!removeTarget}
					onConfirm={() => {
						if (removeTarget) remove.mutate(removeTarget.claimId);
					}}
				/>
			</CardContent>
		</Card>
	);
}
