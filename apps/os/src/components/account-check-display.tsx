import type { ProviderIdentityMount } from "@tedix/api-contract/schemas/provider-identity-profile";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { sentenceCase } from "@/lib/format";

export function accountCheckChoices<
	Item extends { mount: ProviderIdentityMount },
>(items: readonly Item[], apps: readonly { id: string; name: string }[]) {
	const appNames = new Map(apps.map((app) => [app.id, app.name]));
	const groups = new Map<string, number>();
	const choices = items.map((item) => {
		const { rootAppId, mountedToolId, connectionScope } = item.mount;
		const app = appNames.get(rootAppId)?.trim();
		const action = sentenceCase(mountedToolId.replace(/[-.]+/g, " "));
		const label = `${app ? `${app} · ` : ""}${action} · ${connectionScope} connection`;
		const number = (groups.get(label) ?? 0) + 1;
		groups.set(label, number);
		return { item, label, number };
	});
	return choices.map(({ item, label, number }) => ({
		item,
		label: groups.get(label) === 1 ? label : `${label} · Check ${number}`,
	}));
}

export function AccountCheckDetails({
	mount,
	label,
}: {
	mount: ProviderIdentityMount;
	label: string;
}) {
	return (
		<Collapsible>
			<CollapsibleDefaultTrigger>
				Connection details<span className="sr-only"> for {label}</span>
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent>
				<Text as="p" role="caption" tone="secondary" className="wrap-anywhere">
					Mounted tool: {mount.mountedToolId}
					<br />
					Provider: {mount.providerId}
					<br />
					Connection instance: {mount.connectionInstanceId ?? "Selected at use"}
				</Text>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
