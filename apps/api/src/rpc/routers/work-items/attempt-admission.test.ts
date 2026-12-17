import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import {
	compileFactoryCycle,
	readFactoryCycle,
} from "../../../services/factory-cycle";
import preset from "../../../services/agent-surface-assurance.fixture.json";
import { admitWorkAttempt, previewWorkAttempt } from "./attempt-admission";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { WorkAdmissionError } from "@tedix/db/queries/work-items/admissions";
import {
	prepareWorkAdmission,
	previewWorkAdmission,
} from "@tedix/db/queries/work-items/admission-record";
import { getWorkAdmissionSpecification } from "@tedix/db/queries/work-items/admission-specifications";

vi.mock("@tedix/db/queries/work-items/work-item-reads", () => ({
	getWorkItemById: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/attempt-reads", () => ({
	listWorkItemAttempts: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/budgets", () => ({
	ensureWorkCostAlertEnvelope: vi.fn(async () => {}),
}));
vi.mock(
	"@tedix/db/queries/work-items/admission-record",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/admission-record")
		>()),
		prepareWorkAdmission: vi.fn(),
		previewWorkAdmission: vi.fn(),
	}),
);
vi.mock(
	"@tedix/db/queries/work-items/admission-specifications",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/admission-specifications")
		>()),
		getWorkAdmissionSpecification: vi.fn(),
	}),
);

const id = "e3cfb2ce-cc50-4ca6-a98c-f74b870ffb00";
const revision = "53d33350-8cc0-4673-ae19-98fc2f64b897";
const db = {} as Parameters<typeof admitWorkAttempt>[0];
const params = {
	workItem: { id, orgId: id, version: 1, admissionSpecRevision: "spec-1" },
	executor: { type: "tedi" as const, id: revision },
	leaseTtlMs: 300000,
	now: "2026-08-28T00:00:00.000Z",
};
type Item = NonNullable<Awaited<ReturnType<typeof getWorkItemById>>>;

async function fixture() {
	const proposal = await compileFactoryCycle({
		request: CreateWorkItemInputSchema.parse({
			title: "cycle",
			projectId: id,
			objectiveId: revision,
			factoryCycle: {
				workspaceId: id,
				blueprintRevisionId: revision,
				templateKey: "deliverable",
				cycleKey: "scan-a",
				sourceRefs: [{ uri: "git:tedix", revision: "sha-a" }],
			},
		}),
		factory: OsBlueprintDefinitionSchema.parse(preset).factory!,
		definitionDigest: "digest-a",
	});
	const cycle = readFactoryCycle(proposal.metadata!)!;
	const item = {
		...params.workItem,
		...cycle.execution,
		maxAttempts: preset.factory!.limits.maxAttemptsPerCycle,
		metadata: proposal.metadata,
		acceptanceContract: cycle.acceptanceContract,
	} as Item;
	vi.mocked(getWorkItemById).mockResolvedValue(item);
	vi.mocked(listWorkItemAttempts).mockResolvedValue({
		data: [],
		nextCursor: null,
	});
	vi.mocked(getWorkAdmissionSpecification).mockResolvedValue({
		...cycle.admissionSpecification,
		workItemId: id,
		workItemVersion: 1,
		admissionSpecRevision: "spec-1",
	});
	return item;
}

beforeEach(() => vi.resetAllMocks());
describe("shared factory admission", () => {
	it("previews with the same pinned factory checks without recording admission", async () => {
		const item = await fixture();
		vi.mocked(previewWorkAdmission).mockResolvedValue({
			rejection: { code: "budget_blocked", reason: "Budget exhausted" },
		} as Awaited<ReturnType<typeof previewWorkAdmission>>);
		expect(
			await previewWorkAttempt(db, { ...params, workItem: item }),
		).toMatchObject({
			rejection: { code: "budget_blocked" },
		});
		expect(prepareWorkAdmission).not.toHaveBeenCalled();
		await expect(
			previewWorkAttempt(db, {
				...params,
				workItem: { ...item, riskLevel: "low" },
			}),
		).rejects.toThrow();
		expect(getWorkItemById).not.toHaveBeenCalled();
		expect(previewWorkAdmission).toHaveBeenCalledTimes(1);
	});
	it("uses canonical admission, including approval denials", async () => {
		await fixture();
		vi.mocked(prepareWorkAdmission).mockRejectedValue(
			new WorkAdmissionError("approval_blocked", "approval_required"),
		);
		await expect(admitWorkAttempt(db, params)).rejects.toMatchObject({
			code: "CONFLICT",
			message: "approval_required",
			data: { rejectionCode: "approval_blocked", reason: "approval_required" },
		});
		expect(prepareWorkAdmission).toHaveBeenCalledWith(
			db,
			expect.objectContaining({
				expectedWorkItemVersion: 1,
				expectedAdmissionSpecRevision: "spec-1",
				executorId: revision,
			}),
		);
	});
	it("rejects stale reads and retries before issuing a new admission", async () => {
		const item = await fixture();
		vi.mocked(getWorkItemById).mockResolvedValue({ ...item, version: 2 });
		await expect(admitWorkAttempt(db, params)).rejects.toThrow("Work changed");
		vi.mocked(getWorkItemById).mockResolvedValue(item);
		vi.mocked(listWorkItemAttempts).mockResolvedValue({
			data: [{}, {}] as Awaited<
				ReturnType<typeof listWorkItemAttempts>
			>["data"],
			nextCursor: null,
		});
		await expect(admitWorkAttempt(db, params)).rejects.toThrow("retry budget");
		expect(prepareWorkAdmission).not.toHaveBeenCalled();
	});
	it("cannot weaken pinned execution requirements through a Work edit", async () => {
		const item = await fixture();
		vi.mocked(getWorkItemById).mockResolvedValue({ ...item, riskLevel: "low" });
		await expect(admitWorkAttempt(db, params)).rejects.toThrow(
			"pinned template",
		);
		expect(prepareWorkAdmission).not.toHaveBeenCalled();
	});
});
