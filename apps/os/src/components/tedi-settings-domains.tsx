import { Trash } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type * as z from "zod";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Collection, SettingsSection } from "@/components/kumo/page";
import { ResponsiveFormSurface } from "@/components/kumo/responsive-form-surface";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { osQueryKeys } from "@/lib/os-query-options";
import { tediDomainsQueryOptions } from "@/lib/query-options/tedis";
import {
	TEDIS_DELETE_DENIED_REASON,
	useCanDeleteTedis,
} from "@/lib/tedi-permissions";
import type { customDomainSchema } from "./custom-domain-schema";
import { SettingsRecordRow } from "./settings-record-row";
import { CustomDomainForm } from "./tedi-custom-domain-form";
import { useTediSettingsRemoval } from "./tedi-settings-removal";
import { didSave } from "./tedi-settings-update";

const DOMAIN_STATUS_LABELS: Record<string, string> = {
	pending: "Waiting for setup",
	active: "Working",
	error: "Needs attention",
};

export function TediDomainSettings({
	tediId,
	canManage,
}: {
	tediId: string;
	canManage: boolean;
}) {
	const queryClient = useQueryClient();
	const canDelete = useCanDeleteTedis();
	const [domainFormOpen, setDomainFormOpen] = useState(false);
	const domains = useQuery(tediDomainsQueryOptions(tediId));
	const addDomain = useMutation({
		mutationFn: (value: z.output<typeof customDomainSchema>) =>
			osApi.tedis.addCustomDomain({ tediId, hostname: value.hostname }),
		onSuccess: async () => {
			await queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() });
		},
		onError: (error) =>
			toast.error(errorMessage(error, "Could not add the domain")),
	});
	const removeDomain = useMutation({
		mutationFn: (domainId: string) =>
			osApi.tedis.removeCustomDomain({ tediId, domainId }),
		onSuccess: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.tedis() }),
		onError: (error) =>
			toast.error(errorMessage(error, "Could not remove the domain")),
	});
	const { target, askRemoval, dialogProps } =
		useTediSettingsRemoval(removeDomain);

	return (
		<SettingsSection
			heading="Custom domains"
			description="Adding a domain here only saves its name. Pointing the domain at Tedix and setting up its certificate are separate steps."
		>
			<ResponsiveFormSurface
				title="Add custom domain"
				description="Save the name of a domain for this tedi."
				mobileOpen={domainFormOpen}
				onMobileOpenChange={setDomainFormOpen}
			>
				<CustomDomainForm
					disabled={!canManage || addDomain.isPending}
					onSave={(value) => didSave(addDomain.mutateAsync(value))}
				/>
			</ResponsiveFormSurface>
			<Collection aria-label="Custom domains">
				{(domains.data?.data ?? []).map((domain) => (
					<SettingsRecordRow
						key={domain.id}
						title={
							<>
								<Text role="body" weight="medium">
									{domain.hostname}
								</Text>
								<Badge variant="outline">
									{DOMAIN_STATUS_LABELS[domain.status ?? "pending"] ??
										"Not known"}
								</Badge>
							</>
						}
						trailing={
							<Button
								variant="ghost"
								size="icon-sm"
								aria-label={`Remove ${domain.hostname}`}
								disabled={!canDelete || removeDomain.isPending}
								title={!canDelete ? TEDIS_DELETE_DENIED_REASON : undefined}
								onClick={() =>
									askRemoval({ id: domain.id, name: domain.hostname })
								}
								icon={<Trash className="size-4" />}
							/>
						}
					/>
				))}
			</Collection>
			<ConfirmDialog
				{...dialogProps}
				title={`Remove domain ${target?.name ?? ""}?`}
				description="The domain is no longer linked to this tedi."
				confirmLabel="Remove domain"
				pendingLabel="Removing…"
			/>
		</SettingsSection>
	);
}
