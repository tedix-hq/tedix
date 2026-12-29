import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";

export type DocumentContent = Extract<OsOutputContent, { kind: "document" }>;

export interface DocClientBridge {
	call<T = unknown>(method: string, args?: unknown): Promise<T>;
	onNavigate?(handler: (anchor: string) => void): Promise<void>;
}
