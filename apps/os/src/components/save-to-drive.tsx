import { useQueries } from "@tanstack/react-query";
import type {
	DriveSaveProvider,
	SaveExportToDriveInput,
} from "@tedix/api-contract/schemas/drive-export-save";
import { Link } from "@/components/kumo/link";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	connectionsOverviewQueryOptions,
	connectionsPageInput,
} from "@/lib/query-options/connections";

/** One of the person's own connected drives an export can be saved to. */
export type DriveSaveTarget = {
	provider: DriveSaveProvider;
	connectionInstanceId: string;
	label: string;
};

export type DriveExportFile = Pick<
	SaveExportToDriveInput,
	"fileName" | "mimeType" | "content"
>;

const DRIVE_NAMES: Record<DriveSaveProvider, string> = {
	"google-drive": "Google Drive",
	"microsoft-graph-files": "OneDrive",
};

/**
 * The person's stored drive accounts. The save request checks the selected
 * account. Show account labels when there is a choice so the destination is explicit.
 */
export function useDriveSaveTargets(): DriveSaveTarget[] {
	const providers = Object.keys(DRIVE_NAMES) as DriveSaveProvider[];
	return useQueries({
		queries: providers.map((provider) => ({
			...connectionsOverviewQueryOptions({
				...connectionsPageInput("personal"),
				providerId: provider,
				accountChecks: "later",
			}),
			staleTime: 5 * 60_000,
		})),
		combine: (results) =>
			results.flatMap((result, index): DriveSaveTarget[] => {
				const provider = providers[index]!;
				const accounts = (result.data?.rows ?? []).filter(
					(row) =>
						row.provider.appId === provider &&
						row.scope === "user" &&
						row.hasStoredGrant &&
						row.connectionInstanceId,
				);
				return accounts.map((account) => ({
					provider,
					connectionInstanceId: account.connectionInstanceId!,
					label:
						accounts.length > 1
							? `Save to ${DRIVE_NAMES[provider]} · ${account.instanceLabel}`
							: `Save to ${DRIVE_NAMES[provider]}`,
				}));
			}),
	});
}

/** Read a downloaded file as base64 for the save request. */
export async function blobToBase64(blob: Blob): Promise<string> {
	const dataUrl = await new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
	return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

/** Save one exported file to the person's drive and show where it went, or why it did not. */
export async function saveExportToDrive(
	target: DriveSaveTarget,
	file: DriveExportFile,
): Promise<void> {
	const driveName = DRIVE_NAMES[target.provider];
	try {
		const saved = await osApi.connections.saveExportToDrive({
			provider: target.provider,
			connectionInstanceId: target.connectionInstanceId,
			...file,
		});
		toast.success(`Saved to ${driveName}`, {
			description: (
				<Link href={saved.url} target="_blank" rel="noreferrer noopener">
					Open {saved.name}
				</Link>
			),
		});
	} catch (error) {
		toast.error(`Could not save to ${driveName}`, {
			description: errorMessage(
				error,
				"Try again, or reconnect the drive in Connections.",
			),
		});
	}
}
