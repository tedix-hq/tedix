import { type ErrorComponentProps, useRouter } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import { LoadError } from "@/components/kumo/alert";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Link as KumoLink } from "@/components/kumo/link";
import { PageBack } from "@/components/kumo/page";
import { DetailLayout } from "@/components/kumo/page-shell";
import { orpcErrorCode } from "@/lib/orpc-error";

export function CatalogDetailFrame(
	props: Omit<ComponentProps<typeof DetailLayout>, "back">,
) {
	return (
		<DetailLayout
			back={
				<PageBack render={<KumoLink variant="plain" href="/explore/apps" />}>
					Browse integrations
				</PageBack>
			}
			{...props}
		/>
	);
}

export function AppStoreDetailPending() {
	return <CatalogDetailFrame isPending leading={null} />;
}

export function AppStoreDetailNotFound() {
	return (
		<CatalogDetailFrame
			error={
				<Empty appearance="quiet">
					<EmptyHeader>
						<EmptyTitle>App not found</EmptyTitle>
						<EmptyDescription>
							It may have been removed. Browse integrations to choose another
							app.
						</EmptyDescription>
					</EmptyHeader>
				</Empty>
			}
		/>
	);
}

export function AppStoreDetailRouteError({
	error,
	reset,
}: ErrorComponentProps) {
	const router = useRouter();
	if (orpcErrorCode(error) === "NOT_FOUND") return <AppStoreDetailNotFound />;
	return (
		<CatalogDetailFrame
			error={
				<LoadError
					title="App is unavailable"
					error={error}
					onRetry={() => {
						reset();
						void router.invalidate();
					}}
				/>
			}
		/>
	);
}
