import type { OsBlueprintExport } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";

function blueprintPackageFilename(name: string, revision: number): string {
	const safeName = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return `${safeName || "blueprint"}-r${revision}.tedix-blueprint.json`;
}

function serializeBlueprintPackage(value: OsBlueprintExport): string {
	return `${JSON.stringify(value, null, 2)}\n`;
}

export function downloadBlueprintPackage(
	value: OsBlueprintExport,
	name: string,
	revision: number,
) {
	const url = URL.createObjectURL(
		new Blob([serializeBlueprintPackage(value)], {
			type: "application/json;charset=utf-8",
		}),
	);
	const anchor = document.createElement("a");
	anchor.href = url;
	anchor.download = blueprintPackageFilename(name, revision);
	anchor.click();
	URL.revokeObjectURL(url);
}

export async function readBlueprintPackageFile(file: File): Promise<string> {
	if (typeof file.text === "function") return file.text();
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.addEventListener("load", () => resolve(String(reader.result ?? "")));
		reader.addEventListener("error", () =>
			reject(new Error("The selected package could not be read.")),
		);
		reader.readAsText(file);
	});
}
