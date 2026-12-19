import { gt } from "drizzle-orm";

export type PageInput = {
	organizationId: string;
	afterId?: string | null;
	limit: number;
};

export type EntityInput = { organizationId: string; entityId: string };

export const after = <TColumn>(column: TColumn, afterId?: string | null) =>
	afterId ? gt(column as Parameters<typeof gt>[0], afterId) : undefined;

export async function first<T>(rows: Promise<T[]>): Promise<T | null> {
	return (await rows)[0] ?? null;
}
