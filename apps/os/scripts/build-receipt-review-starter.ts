import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import manifest from "../src/runtime-apps/receipt-review/manifest.json";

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
	const revision = trip
		? {
				...manifest,
				description:
					"Split receipt-backed trip expenses and send exact saved figures for review.",
				config: {
					...manifest.config,
					settings: { title: "Trip expenses", trip },
				},
				capabilities: [...manifest.capabilities, "work.recommendationReview"],
				operations: [
					...manifest.operations.map((operation) =>
						operation.name === "submit"
							? {
									...operation,
									input: {
										...operation.input,
										properties: {
											...operation.input.properties,
											split: {
												type: "object",
												properties: {
													payer: { type: "string" },
													shares: {
														type: "array",
														items: { type: "string" },
														minItems: 1,
														maxItems: 20,
													},
													rate: {
														type: "string",
														description:
															"Trip currency per original currency unit.",
													},
												},
												required: ["payer", "shares", "rate"],
												additionalProperties: false,
											},
										},
										required: [...(operation.input.required ?? []), "split"],
									},
								}
							: operation,
					),
					{
						name: "correctTrip",
						description:
							"Correct the amount of your own trip receipt and keep the previous amount and reason in its history.",
						effect: "write",
						input: {
							type: "object",
							properties: {
								id: { type: "string", format: "uuid" },
								version: { type: "integer", minimum: 1 },
								amount: { type: "string" },
								reason: { type: "string", maxLength: 400 },
							},
							required: ["id", "version", "amount", "reason"],
							additionalProperties: false,
						},
					},
					{
						name: "prepareTrip",
						description:
							"Prepare the claim and comparison Sheet with receipt version links for the existing recommendation review. Pass all the id/version pairs from list.trip.expenses in order. Save both Outputs in this workspace and request a question from a named human with the existing recommendation review metadata.",
						effect: "write",
						input: {
							type: "object",
							properties: {
								versions: {
									type: "array",
									minItems: 1,
									maxItems: 100,
									items: {
										type: "object",
										properties: {
											id: { type: "string", format: "uuid" },
											version: { type: "integer", minimum: 1 },
										},
										required: ["id", "version"],
										additionalProperties: false,
									},
								},
							},
							required: ["versions"],
							additionalProperties: false,
						},
					},
				],
			}
		: manifest;
	return OsBlueprintDefinitionSchema.parse({
		gadgets: [
			{
				name: revision.config.settings.title,
				manifest: revision,
				files: Object.fromEntries(files),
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
