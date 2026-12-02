import type { AgentRuntime, InitialContext, RuntimeDerivation, RuntimeHistoryMessage, RuntimeSession, RuntimeSessionDescriptor, RuntimeSessionInfo } from "../agent-runtime";
import { PiSessionStore } from "./sessions/session-store";
import { PiSessionFactory } from "./sessions/session-factory";
import type { PiConfig, PiModelBinding } from "./types";
import type { ModelSelection, ProviderSaveInput } from "../../../../../shared/agent";
import type { ModelCatalog, PreparedModel } from "../../models/model-catalog";
import { createPiProviderManager } from "./providers/create-providers";
import type { PiProviderManager } from "./providers/provider-manager";
import { PiExecution } from "./sessions/execution";
import type { BrowserCall } from "../../../../../shared/browser";
import type { WordcraftDeps } from "./tools/wordcraft-tools";

/** Application-facing runtime adapter; all SDK types stay inside this directory. */
export class PiAdapter implements AgentRuntime, ModelCatalog {
  private readonly providers: PiProviderManager;
  private readonly store: PiSessionStore;
  private readonly factory: PiSessionFactory;
  constructor(
    private readonly config: PiConfig,
    browser?: BrowserCall,
    emitAuth?: (state: import("../../../../../shared/agent").ProviderAuthState) => void,
    emitCatalog?: (providerId: string) => void,
    wordcraft?: WordcraftDeps | boolean,
  ) {
    this.providers = createPiProviderManager(config, !!browser, emitAuth, emitCatalog);
    this.store = new PiSessionStore(config);
    const wordcraftDeps = wordcraft === true ? {} : wordcraft || undefined;
    this.factory = new PiSessionFactory(
      config,
      browser,
      this.providers.configureAgent,
      wordcraftDeps,
    );
  }
  startBackgroundWork() { this.providers.startBackgroundWork(); }
  refreshProviderModels(providerId: string) { return this.providers.refreshProviderModels(providerId); }
  get auth() { return this.providers.auth; }
  listProviders() { return this.providers.listProviders(); }
  saveProvider(input: ProviderSaveInput) { return this.providers.saveProvider(input); }
  removeProvider(providerId: string) { return this.providers.removeProvider(providerId); }
  async prepareModel(selection: ModelSelection): Promise<PreparedModel> {
    const binding = await this.providers.prepare(selection);
    return { selection: { ...selection }, configVersion: binding.version, openSession: descriptor => this.openExecution(descriptor, binding) };
  }
  setSessionName(descriptor: RuntimeSessionDescriptor, name: string): void { this.store.setSessionName(descriptor, name); }
  deleteSession(descriptor: RuntimeSessionDescriptor): void { this.store.deleteSession(descriptor); }
  createSession(options?: { initialContext?: InitialContext }): Promise<RuntimeSessionDescriptor> { return this.store.createSession(options); }
  listSessions(): Promise<RuntimeSessionInfo[]> { return this.store.listSessions(); }
  readHistory(descriptor: RuntimeSessionDescriptor): Promise<RuntimeHistoryMessage[]> { return this.store.readHistory(descriptor); }
  readUsage(descriptor: RuntimeSessionDescriptor) { return this.store.readUsage(descriptor); }
  readDerivation(descriptor: RuntimeSessionDescriptor): Promise<RuntimeDerivation | undefined> { return this.store.readDerivation(descriptor); }
  async openSession(descriptor: RuntimeSessionDescriptor): Promise<RuntimeSession> {
    const { provider, modelId } = this.config;
    if (!provider || !modelId) throw new Error("请先在 Mozi 中选择并配置模型。");
    const binding = await this.providers.prepare({ providerId: provider, modelId });
    return this.openExecution(descriptor, binding);
  }
  private async openExecution(descriptor: RuntimeSessionDescriptor, binding?: PiModelBinding): Promise<RuntimeSession> {
    // The adapter owns the reservation until creation succeeds; execution then owns release.
    const manager = this.store.acquire(descriptor);
    try {
      const session = await this.factory.create(manager, descriptor, binding);
      return new PiExecution(session, manager, () => this.store.release(descriptor));
    } catch (error) { this.store.release(descriptor); throw error; }
  }
  dispose(): void { this.providers.dispose(); }
}
