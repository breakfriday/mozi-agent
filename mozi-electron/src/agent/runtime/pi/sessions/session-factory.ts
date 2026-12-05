import {
  createAgentSession,
  DefaultResourceLoader,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { registerExtension as registerSessionViewer } from "@hfrancisla/pi-session-viewer/dist/extension/index.js";
import type {
  AgentSession,
  ExtensionAPI,
  SessionManager,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RuntimeSessionDescriptor } from "../../agent-runtime";
import type { PiConfig, PiModelBinding } from "../types";
import { failure } from "../../../errors";
import type { BrowserCall } from "../../../../../../shared/browser";
import { createBrowserTool } from "../tools/browser-tools";
import { createWordcraftTool, type WordcraftDeps } from "../tools/wordcraft-tools";
import { collectToolGuidelines } from "./prompt/tool-guidelines";
import {
  MOZI_SYSTEM_PROMPT,
  BROWSER_WEB_GUIDELINES,
  PROVIDER_WEB_GUIDELINES,
  DOUYIN_FAVORITES_GUIDELINES,
  MOZI_SYSTEM_PROMPT_1,
  sys_3,
} from "./prompt/mozi-guidelines";
import { parseRunEntry } from "./session-entries";

/** SDK configuration/resource customization has a single assembly point. */
export class PiSessionFactory {
  constructor(
    private readonly config: PiConfig,
    private readonly browser?: BrowserCall,
    private readonly configureAgent?: PiModelBinding["configureAgent"],
    private readonly wordcraftDeps?: WordcraftDeps,
  ) {}
  async create(
    manager: SessionManager,
    descriptor: RuntimeSessionDescriptor,
    binding?: PiModelBinding,
  ): Promise<AgentSession> {
    if (!binding)
      throw failure("INVALID_ARGUMENT", "请先在 Mozi 中选择并配置模型。");
    const piDir = path.join(this.config.dataDir, "providers");
    const modelRuntime = binding.runtime;
    const model = binding.model;
    const settings = SettingsManager.inMemory({ cacheWarming: "off" });
    const browser =
      (binding?.webMode ?? (this.browser ? "browser" : "provider")) ===
      "browser"
        ? this.browser
        : undefined;
    const browserTool = browser
      ? createBrowserTool(browser, descriptor.sessionId, () => {
          const entries = manager.getEntries();
          for (let i = entries.length - 1; i >= 0; i--) {
            const run = parseRunEntry(entries[i]);
            if (run) return run.runId;
          }
        })
      : undefined;
    const wordcraftTool = this.wordcraftDeps
      ? createWordcraftTool(descriptor.cwd, this.wordcraftDeps)
      : undefined;
    // This list is the single source for active custom tools and their prompt rules.
    const activeCustomTools = [browserTool, wordcraftTool].filter(
      (tool): tool is ToolDefinition => Boolean(tool),
    );
    const douyinSkillPath = path.join(
      os.homedir(),
      ".agents",
      "skills",
      "douyin-open-cli",
    );
    const additionalSkillPaths = fs.existsSync(douyinSkillPath)
      ? [douyinSkillPath]
      : [];
    const loader = new DefaultResourceLoader({
      cwd: descriptor.cwd,
      agentDir: piDir,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      additionalSkillPaths,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        {
          name: "pi-session-viewer",
          hidden: true,
          factory: (pi) =>
            registerSessionViewer(pi, {
              sessionRoot: path.join(this.config.dataDir, "pi-sessions"),
              openBrowser: () => {},
            }),
        },
        ...(browserTool
          ? [
              {
                name: "mozi-browser",
                hidden: true,
                factory: (pi: ExtensionAPI) => {
                  pi.registerTool(browserTool);
                },
              },
            ]
          : []),
        ...(wordcraftTool
          ? [
              {
                name: "mozi-wordcraft",
                hidden: true,
                factory: (pi: ExtensionAPI) => {
                  pi.registerTool(wordcraftTool);
                },
              },
            ]
          : []),
      ],
      systemPrompt: MOZI_SYSTEM_PROMPT,
      appendSystemPrompt: [
        browser ? BROWSER_WEB_GUIDELINES : PROVIDER_WEB_GUIDELINES,
        ...(additionalSkillPaths.length > 0 ? [DOUYIN_FAVORITES_GUIDELINES] : []),
        ...collectToolGuidelines(activeCustomTools),
      ],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd: descriptor.cwd,
      agentDir: piDir,
      modelRuntime,
      model,
      thinkingLevel: binding?.thinkingLevel,
      sessionManager: manager,
      settingsManager: settings,
      resourceLoader: loader,
      tools: [
        "read",
        "bash",
        "edit",
        "write",
        ...activeCustomTools.map((tool) => tool.name),
      ],
    });
    (binding?.configureAgent ?? this.configureAgent)?.(
      session.agent,
      !!browser,
    );
    return session;
  }
}
