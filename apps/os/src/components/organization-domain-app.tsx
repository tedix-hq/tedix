import { germanCopy } from "@/shared/os-copy-de";
import { errorMessage } from "@/lib/orpc-error";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { FormInput } from "@/components/forms/form-input";
import {
	Alert,
	AlertDescription,
	AlertTitle,
	LoadError,
} from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { FormField } from "@/components/kumo/forms/form-field";
import { SettingsForm } from "@/components/kumo/forms/settings-form";
import { useZodForm } from "@/components/kumo/forms/use-zod-form";
import {
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
	SettingsSection,
	SettingsSectionContent,
} from "@/components/kumo/page";
import { LoadingArea } from "@/components/loading-area";
import { customDomainSchema } from "@/components/custom-domain-schema";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

const DOMAIN_STATUS_LABEL = {
	pending: "Waiting for DNS",
	provisioning: "Setting up secure access",
	active: "Verified",
	removing: "Removing domain",
} as const;

type DomainMutationAction =
	| { action: "add"; hostname: string }
	| { action: "verify" }
	| { action: "remove" };

export function OrganizationDomainApp({
	organizationId,
}: {
	organizationId: string;
}) {
	const context = useOsOperationalContext();
	const authorized =
		context.data?.organization.id === organizationId &&
		["owner", "admin"].includes(context.data.authority.role ?? "");
	const cache = useQueryClient();
	const domain = useQuery({
		...osQuery.organizations.getCustomDomain.queryOptions({ input: {} }),
		enabled: authorized,
	});
	const [confirmRemove, setConfirmRemove] = useState(false);
	const change = useMutation({
		mutationFn: async (input: DomainMutationAction) => {
			if (input.action === "add")
				return osApi.organizations.beginCustomDomain({
					hostname: input.hostname,
				});
			if (!domain.data) throw new Error("Reload the domain before continuing.");
			const claim = { claimId: domain.data.claimId };
			return input.action === "verify"
				? osApi.organizations.verifyCustomDomain(claim)
				: osApi.organizations.removeCustomDomain(claim);
		},
		onSuccess: (_data, variables) => {
			if (variables.action === "add") form.reset({ hostname: "" });
			if (variables.action === "remove") setConfirmRemove(false);
		},
		onSettled: () =>
			cache.invalidateQueries({
				queryKey: osQuery.organizations.getCustomDomain.key(),
			}),
	});
	const form = useZodForm({
		schema: customDomainSchema,
		defaultValues: { hostname: "" },
		onSubmit: ({ value }) => {
			change.mutate({ action: "add", hostname: value.hostname });
		},
	});
	if (!authorized)
		return (
			<p className="text-kumo-subtle type-tedix-body">
				Only an organization owner or administrator can manage its domain.
			</p>
		);
	return (
		<SettingsSection
			aria-label={germanCopy("Organization domain", "Domain der Organisation")}
		>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>
						{germanCopy("Share domain", "Domain für Freigabelinks")}
					</SectionTitle>
					<SectionDescription>
						{germanCopy(
							"Use your own hostname for this organization's share links. Add the DNS records below, then verify the domain.",
							"Verwende für Freigabelinks deiner Organisation eine eigene Adresse. Füge die angezeigten DNS-Einträge bei deinem Domainanbieter hinzu und bestätige dann die Domain.",
						)}
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			<SettingsSectionContent className="grid gap-4 type-tedix-body">
				{change.error && (
					<Alert variant="destructive">
						<AlertTitle>Domain could not be updated</AlertTitle>
						<AlertDescription>
							{errorMessage(change.error, "The request failed. Try again.")}
						</AlertDescription>
					</Alert>
				)}
				{domain.isPending ? (
					<LoadingArea className="h-16" label="Loading domain" size="base" />
				) : domain.isError ? (
					<LoadError
						title="Domain could not be loaded"
						error={domain.error}
						onRetry={() => void domain.refetch()}
						retrying={domain.isFetching}
					/>
				) : domain.data ? (
					<>
						<p className="break-all">
							<strong>{domain.data.hostname}</strong> ·{" "}
							{DOMAIN_STATUS_LABEL[domain.data.status]}
						</p>
						{domain.data.status === "active" ? (
							<p role="status">Verified. Share links can use this hostname.</p>
						) : (
							<p>
								Add the TXT and CNAME records below, then select Verify domain.
								After the ownership check, additional DNS records may appear for
								the certificate. If they aren’t ready yet, wait a moment and
								select Verify domain again.
							</p>
						)}
						<dl className="space-y-2 break-all">
							<dt className="font-semibold">TXT name</dt>
							<dd>
								<code>{domain.data.txtName}</code>
							</dd>
							<dt className="font-semibold">TXT value</dt>
							<dd>
								<code>{domain.data.txtValue}</code>
							</dd>
							<dt className="font-semibold">CNAME</dt>
							<dd>
								<code>
									{domain.data.hostname} → {domain.data.cnameTarget}
								</code>
							</dd>
						</dl>
						{domain.data.status !== "active" &&
							domain.data.validationRecords.length > 0 && (
								<div className="grid gap-2">
									<p>
										Add each validation record below, even if two records have
										the same name. Then verify again once DNS has updated.
									</p>
									<dl className="space-y-2 break-all">
										{domain.data.validationRecords.map((record) => (
											<div
												key={`${record.type}:${record.name}:${record.value}`}
											>
												<dt>
													{record.type} · {record.name}
												</dt>
												<dd>
													<code>{record.value}</code>
												</dd>
											</div>
										))}
									</dl>
								</div>
							)}
						<p>
							Removing this domain stops links on it. Links on your Tedix
							hostname remain available.
						</p>
						<div className="flex flex-wrap gap-2">
							<Button
								disabled={change.isPending || domain.data.status === "removing"}
								onClick={() => change.mutate({ action: "verify" })}
							>
								Verify domain
							</Button>
							<Button
								variant="destructive"
								disabled={change.isPending}
								onClick={() => setConfirmRemove(true)}
							>
								Remove domain
							</Button>
						</div>
					</>
				) : (
					<SettingsForm
						className="sm:grid-cols-[minmax(0,1fr)_auto]"
						onSubmit={(event) => {
							event.preventDefault();
							void form.handleSubmit();
						}}
					>
						<FormField
							form={form}
							name="hostname"
							label={germanCopy("Hostname", "Internetadresse")}
						>
							{(field, meta) => (
								<FormInput
									field={field}
									{...meta}
									placeholder="share.example.com"
									autoComplete="off"
									maxLength={253}
									disabled={change.isPending}
								/>
							)}
						</FormField>
						<Button
							type="submit"
							className="self-end"
							disabled={change.isPending}
						>
							{germanCopy("Add domain", "Domain hinzufügen")}
						</Button>
					</SettingsForm>
				)}
				{change.isPending && <p role="status">Updating domain…</p>}
				<ConfirmDialog
					open={confirmRemove && domain.data != null}
					onOpenChange={setConfirmRemove}
					title={`Remove ${domain.data?.hostname ?? ""}?`}
					description="Removing this domain stops links on it. Links on your Tedix hostname remain available."
					confirmLabel="Remove domain"
					pendingLabel="Removing…"
					destructive
					isPending={change.isPending && change.variables?.action === "remove"}
					confirmDisabled={!domain.data}
					error={
						change.variables?.action === "remove" ? change.error : undefined
					}
					onConfirm={() => change.mutate({ action: "remove" })}
				/>
			</SettingsSectionContent>
		</SettingsSection>
	);
}
