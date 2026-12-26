import type { WorkItemAcceptanceContract } from "../schema/work-items";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import { customType } from "drizzle-orm/pg-core";

/**
 * Task text that agents, members and settlement all read as it is stored. A
 * quoted billing answer loses its figures on the way in, so no writer and no
 * reader of these columns needs a rule of its own.
 */
export const taskText = customType<{ data: string; driverData: string }>({
	dataType: () => "text",
	toDriver: (value) => withoutQuotedAnswers(value),
});

export const taskContract = customType<{
	data: WorkItemAcceptanceContract;
	driverData: unknown;
}>({
	dataType: () => "jsonb",
	toDriver: (value) =>
		JSON.stringify(withoutQuotedAnswers(value as unknown as JsonValue, true)),
});

/**
 * Run records, requests, card versions and answers. The store refuses to change
 * a saved one, so a row keeps the billing answer it quotes, and every read of
 * these columns leaves the figures out, whichever service or Worker asks.
 */
export const keptText = customType<{ data: string; driverData: string }>({
	dataType: () => "text",
	fromDriver: (saved) => withoutQuotedAnswers(saved),
});

export const keptJson = customType<{ data: unknown; driverData: unknown }>({
	dataType: () => "jsonb",
	toDriver: (value) => JSON.stringify(value),
	fromDriver: (saved) => withoutQuotedAnswers(saved as JsonValue),
});
