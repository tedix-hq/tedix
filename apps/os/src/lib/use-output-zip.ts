import { toast } from "@/components/kumo/toast";
import { errorMessage } from "@/lib/orpc-error";
import { useMutation } from "@tanstack/react-query";
import {
	OS_OUTPUT_ZIP_FILE_LIMIT,
	OS_OUTPUT_ZIP_MIB_LIMIT,
	type OutputZipSelection,
} from "@tedix/api-contract/schemas/os-output-bulk";

export const outputZipLimitLabel = `Up to ${OS_OUTPUT_ZIP_FILE_LIMIT} files and ${OS_OUTPUT_ZIP_MIB_LIMIT} MiB of file content`;

export function useOutputZip() {
	return useMutation({
		mutationFn: async (selection: OutputZipSelection) => {
			if ((selection.outputIds?.length ?? 0) > OS_OUTPUT_ZIP_FILE_LIMIT)
				throw new Error(`Select at most ${OS_OUTPUT_ZIP_FILE_LIMIT} files.`);
			const { osApi, OS_API_URL } = await import("./api");
			const { download } =
				await osApi.osWorkspaces.outputs.downloadZip(selection);
			const { pathname, search } = new URL(download);
			if (pathname !== "/os-output-zip")
				throw new Error("The ZIP download is unavailable.");
			const response = await fetch(`${OS_API_URL}${pathname}${search}`, {
				credentials: "include",
			});
			if (!response.ok)
				throw new Error(
					response.headers.get("Content-Type")?.startsWith("text/plain")
						? await response.text()
						: "The ZIP download is unavailable.",
				);
			const encodedName = response.headers
				.get("Content-Disposition")
				?.match(/filename\*=UTF-8''([^;]+)/i)?.[1];
			const href = URL.createObjectURL(await response.blob());
			const link = document.createElement("a");
			link.href = href;
			link.download = encodedName
				? decodeURIComponent(encodedName)
				: "Files.zip";
			link.click();
			setTimeout(() => URL.revokeObjectURL(href), 30_000);
			return Number(response.headers.get("X-Tedix-Zip-Omissions"));
		},
		onSuccess: (omissions) => {
			if (omissions > 0) {
				toast.message(
					`${omissions} ${omissions === 1 ? "file was" : "files were"} not included`,
					{
						description:
							"See “Files not included.txt” inside the ZIP for details.",
					},
				);
			}
		},
		onError: (error) =>
			toast.error("Could not download files", {
				description: errorMessage(error, "Try downloading the files again."),
			}),
	});
}
