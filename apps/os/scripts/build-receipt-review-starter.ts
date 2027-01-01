import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { receiptReviewManifest } from "../src/runtime-apps/receipt-review/receipt-review-manifest";

const source = new URL("../src/runtime-apps/receipt-review/", import.meta.url);

export async function buildReceiptReviewStarter(trip?: {
	people: string[];
	currency: string;
	minorDigits: number;
}) {
	const files = await Promise.all(
		["client.js", "server.js", "README.md"].map(async (name) => [
			name,
			await Bun.file(new URL(name, source)).text(),
		]),
	);
	const manifest = receiptReviewManifest(trip);
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: manifest.config.settings.title,
				manifest,
				files: {
					...Object.fromEntries(files),
					"preview.json": await Bun.file(
						new URL(trip ? "trip-preview.json" : "preview.json", source),
					).text(),
				},
			},
		],
	});
}

if (import.meta.main) {
	const [currency, minorDigits, ...people] = Bun.argv.slice(2);
	const trip = currency
		? { currency, minorDigits: Number(minorDigits), people }
		: undefined;
	console.log(JSON.stringify(await buildReceiptReviewStarter(trip)));
}
