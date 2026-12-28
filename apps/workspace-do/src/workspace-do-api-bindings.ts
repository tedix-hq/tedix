import type {
	WorkspaceDiscardAppDraft,
	WorkspacePublishAppDraft,
} from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	AppOperations,
	WorkspaceListAppOperations,
	WorkspaceRunAppOperation,
} from "@tedix/api-contract/schemas/workspace-app-operation";
import type {
	WorkspaceFileActionResult,
	WorkspaceFileRequest,
} from "@tedix/api-contract/schemas/workspace-file-action";
import type { WorkspaceWorkActionRequest } from "@tedix/api-contract/schemas/workspace-work-action";
import type {
	WorkspaceChatActionRequest,
	WorkspaceChatActionResult,
} from "@tedix/api-contract/schemas/workspace-chat-action";
import type {
	WorkspaceGenerateImage,
	WorkspaceSaveImage,
	WorkspaceSavedImage,
} from "@tedix/api-contract/schemas/workspace-image";
import type {
	WorkspaceConnectionSetupInput,
	WorkspaceConnectionSetupResult,
} from "@tedix/api-contract/schemas/workspace-connection-setup";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { AccountService } from "./accounts";
import type { ChatDestinationService } from "./chat";
import type { WorkspaceManagementService } from "./workspace-management";
import type { CreatedApp } from "./data-port";
import type { MachineService } from "./machine";
import type { PersonService } from "./person";
import type { TeamService } from "./team";
import type { UsageService } from "./usage-limits";
import type { SettingsService } from "./person-settings";
import { WorkspaceDoPersonRpc } from "./workspace-do-person-rpc";

/** Internal API service bindings used by workspace turns and tools. */
export abstract class WorkspaceDoApiBindings extends WorkspaceDoPersonRpc {
	protected async subscribeConversationToWork(
		link: ConversationWorkLink,
	): Promise<void> {
		const api = this.env.API_SERVICE as unknown as {
			subscribeConversationToWork(link: ConversationWorkLink): Promise<void>;
		};
		await api.subscribeConversationToWork(link);
	}

	protected accountService(): AccountService {
		return this.env.API_SERVICE as unknown as AccountService;
	}

	protected excludedWorkspaceWorkProject(input: {
		organizationId: string;
		viewerRole: string;
		tediId?: string | null;
	}): Promise<string | undefined> {
		const api = this.env.API_SERVICE as unknown as {
			excludedWorkspaceWorkProject(
				request: typeof input,
			): Promise<string | undefined>;
		};
		return api.excludedWorkspaceWorkProject(input);
	}

	protected machineService(): MachineService {
		return this.env.API_SERVICE as unknown as MachineService;
	}

	protected connectionSetup(
		input: WorkspaceConnectionSetupInput,
	): Promise<WorkspaceConnectionSetupResult> {
		const api = this.env.API_SERVICE as unknown as {
			workspaceConnectionSetup(
				input: WorkspaceConnectionSetupInput,
			): Promise<WorkspaceConnectionSetupResult>;
		};
		return api.workspaceConnectionSetup(input);
	}

	protected personService(): PersonService {
		return this.env.API_SERVICE as unknown as PersonService;
	}

	protected usageService(): UsageService {
		return this.env.API_SERVICE as unknown as UsageService;
	}

	protected settingsService(): SettingsService {
		return this.env.API_SERVICE as unknown as SettingsService;
	}

	protected teamService(): TeamService {
		return this.env.API_SERVICE as unknown as TeamService;
	}

	protected chatDestinationService(): ChatDestinationService {
		return this.env.API_SERVICE as unknown as ChatDestinationService;
	}

	protected workspaceManagementService(): WorkspaceManagementService {
		return this.env.API_SERVICE as unknown as WorkspaceManagementService;
	}

	protected workspaceFileAction(
		input: WorkspaceFileRequest,
	): Promise<WorkspaceFileActionResult> {
		const api = this.env.API_SERVICE as unknown as {
			workspaceFileAction(
				input: WorkspaceFileRequest,
			): Promise<WorkspaceFileActionResult>;
		};
		return api.workspaceFileAction(input);
	}

	protected workspaceChatAction(
		input: WorkspaceChatActionRequest,
	): Promise<WorkspaceChatActionResult> {
		const api = this.env.API_SERVICE as unknown as {
			workspaceChatAction(
				input: WorkspaceChatActionRequest,
			): Promise<WorkspaceChatActionResult>;
		};
		return api.workspaceChatAction(input);
	}

	protected publishAppDraft(
		input: WorkspacePublishAppDraft,
	): Promise<CreatedApp> {
		const api = this.env.API_SERVICE as unknown as {
			publishWorkspaceAppDraft(
				input: WorkspacePublishAppDraft,
			): Promise<CreatedApp>;
		};
		return api.publishWorkspaceAppDraft(input);
	}

	protected async discardAppDraft(
		input: WorkspaceDiscardAppDraft,
	): Promise<void> {
		const api = this.env.API_SERVICE as unknown as {
			discardWorkspaceAppDraft(input: WorkspaceDiscardAppDraft): Promise<void>;
		};
		await api.discardWorkspaceAppDraft(input);
	}

	protected workspaceWorkAction(
		input: WorkspaceWorkActionRequest,
	): Promise<unknown> {
		const api = this.env.API_SERVICE as unknown as {
			workspaceWorkAction(input: WorkspaceWorkActionRequest): Promise<unknown>;
		};
		return api.workspaceWorkAction(input);
	}

	protected saveWorkspaceImage(
		input: WorkspaceSaveImage,
	): Promise<WorkspaceSavedImage> {
		const api = this.env.API_SERVICE as unknown as {
			saveWorkspaceImage(
				input: WorkspaceSaveImage,
			): Promise<WorkspaceSavedImage>;
		};
		return api.saveWorkspaceImage(input);
	}

	protected generateWorkspaceImage(
		input: WorkspaceGenerateImage,
	): Promise<WorkspaceSavedImage> {
		const api = this.env.API_SERVICE as unknown as {
			generateWorkspaceImage(
				input: WorkspaceGenerateImage,
			): Promise<WorkspaceSavedImage>;
		};
		return api.generateWorkspaceImage(input);
	}

	protected listAppOperations(
		input: WorkspaceListAppOperations,
	): Promise<AppOperations> {
		const api = this.env.API_SERVICE as unknown as {
			listWorkspaceAppOperations(
				input: WorkspaceListAppOperations,
			): Promise<AppOperations>;
		};
		return api.listWorkspaceAppOperations(input);
	}

	protected runAppOperation(
		input: WorkspaceRunAppOperation,
	): Promise<{ result: unknown }> {
		const api = this.env.API_SERVICE as unknown as {
			runWorkspaceAppOperation(
				input: WorkspaceRunAppOperation,
			): Promise<{ result: unknown }>;
		};
		return api.runWorkspaceAppOperation(input);
	}
}
