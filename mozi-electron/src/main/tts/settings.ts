import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  DEFAULT_TTS_SETTINGS,
  parseTtsSettings,
  parseTtsSettingsSaveInput,
  TTS_PROVIDER_CATALOG,
  type TtsSettings,
  type TtsSettingsSaveInput,
  type TtsSettingsView,
} from "../../../../shared/tts";
import type { VolcengineTtsConfig, VolcengineTtsStreamOptions } from "../services/volcengine";

interface StoredDoubaoConsoleCredentials {
  apiKey?: string;
}

interface StoredTtsAuthFile {
  doubaoConsole?: StoredDoubaoConsoleCredentials;
}

export class TtsSettingsStore {
  private readonly settingsPath: string;
  private readonly authPath: string;
  private readonly asrAuthPath: string;
  private settings: TtsSettings;
  private auth: StoredTtsAuthFile;

  constructor(userDataDir: string) {
    this.settingsPath = path.join(userDataDir, "tts-settings.json");
    this.authPath = path.join(userDataDir, "tts-auth.json");
    this.asrAuthPath = path.join(userDataDir, "asr-auth.json");
    this.settings = this.loadSettings();
    this.auth = this.loadAuth();
  }

  getView(): TtsSettingsView {
    const directKey = this.auth.doubaoConsole?.apiKey;
    const sharedKey = directKey ? undefined : this.readSharedAsrApiKey();
    const hasOwnKey = Boolean(directKey);
    const configured = Boolean(directKey || sharedKey);

    return {
      settings: structuredClone(this.settings),
      credentials: {
        volcengine: {
          configured,
          hasApiKey: hasOwnKey,
          ...(sharedKey ? { sharedFromAsr: true } : {}),
        },
      },
      catalog: TTS_PROVIDER_CATALOG,
    };
  }

  save(rawInput: unknown): TtsSettingsView {
    const input: TtsSettingsSaveInput = parseTtsSettingsSaveInput(rawInput);
    this.settings = input.settings;
    this.writeSettings(this.settings);

    if (input.credentials?.volcengine) {
      const patch = input.credentials.volcengine;
      const next: StoredDoubaoConsoleCredentials = { ...this.auth.doubaoConsole };
      if (patch.apiKey !== undefined) {
        if (patch.apiKey) next.apiKey = patch.apiKey;
        else delete next.apiKey;
      }
      this.auth = { doubaoConsole: next };
      this.writeAuthAtomically(this.auth);
    }

    return this.getView();
  }

  /** 将当前持久化的配置与豆包语音控制台密钥转换为 `VolcengineTtsService` 3.0 运行时配置。 */
  toVolcengineConfig(): VolcengineTtsConfig {
    const v = this.settings.providers.volcengine;
    const apiKey = this.auth.doubaoConsole?.apiKey || this.readSharedAsrApiKey() || "";

    return {
      endpoint: v.endpoint,
      modelId: v.modelId,
      apiKey,
      speaker: v.speaker,
      languageCode: v.languageCode,
      format: "pcm",
      sampleRate: 24000,
      speechRate: v.speechRate,
      loudnessRate: v.loudnessRate,
      pitch: v.pitch,
      defaultContextText: v.defaultContextText || undefined,
      dialectBoost: v.dialectBoost,
      enableMarkdownFilter: v.enableMarkdownFilter,
      textNormalization: true,
    };
  }

  defaultStreamOptions(): Partial<VolcengineTtsStreamOptions> {
    return {};
  }

  private loadSettings(): TtsSettings {
    if (!existsSync(this.settingsPath)) return structuredClone(DEFAULT_TTS_SETTINGS);
    try {
      const parsed = JSON.parse(readFileSync(this.settingsPath, "utf8"));
      return parseTtsSettings(parsed);
    } catch {
      return structuredClone(DEFAULT_TTS_SETTINGS);
    }
  }

  private loadAuth(): StoredTtsAuthFile {
    if (!existsSync(this.authPath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.authPath, "utf8")) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      // 仅读取豆包语音控制台专属字段 doubaoConsole，自动忽略旧版火山方舟 Agent Plan 的 volcengine 字段
      const dc = parsed.doubaoConsole;
      if (!dc || typeof dc !== "object" || Array.isArray(dc)) return {};
      const apiKey = (dc as Record<string, unknown>).apiKey;
      return {
        doubaoConsole: {
          ...(typeof apiKey === "string" && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        },
      };
    } catch {
      return {};
    }
  }

  /** 若 TTS 尚未单独保存密钥，支持复用同为豆包语音控制台的 ASR 密钥。 */
  private readSharedAsrApiKey(): string | undefined {
    if (!existsSync(this.asrAuthPath)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(this.asrAuthPath, "utf8")) as Record<string, unknown>;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
      const vr = parsed.volcengineRealtime;
      if (!vr || typeof vr !== "object" || Array.isArray(vr)) return undefined;
      const apiKey = (vr as Record<string, unknown>).apiKey;
      return typeof apiKey === "string" && apiKey.trim() ? apiKey.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  private writeSettings(settings: TtsSettings): void {
    mkdirSync(path.dirname(this.settingsPath), { recursive: true });
    writeFileSync(this.settingsPath, JSON.stringify(settings, null, 2), "utf8");
  }

  /** `0600` 权限临时文件原子落盘，与 `CredentialRepository` 保持一致。 */
  private writeAuthAtomically(auth: StoredTtsAuthFile): void {
    mkdirSync(path.dirname(this.authPath), { recursive: true });
    const temp = `${this.authPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(auth, null, 2), { mode: 0o600, flag: "wx" });
      renameSync(temp, this.authPath);
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }
}
