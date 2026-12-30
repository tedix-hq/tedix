/** Internal runtime → API service binding. The API resolves the recipient. */
export interface TediScheduleNotice {
	organizationId: string;
	tediId: string;
	isolateId: string;
	scheduleId: string;
	name: string;
	expiresAtMs: number;
	stopNotice: string;
	phase: "warning" | "stopped";
}
