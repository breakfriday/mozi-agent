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
  DEFAULT_DEVICE_LINK_ASR_MODEL,
  DEFAULT_DEVICE_LINK_ASR_SETTINGS,
  parseDeviceLinkAsrSettings,
  type DeviceLinkAsrCredentialStatus,
  type DeviceLinkAsrSettings,
  type DeviceLinkAsrSettingsSaveInput,
} from "../../../../shared/device-link";
import type { VolcengineRealtimeAsrConfig } from "../services/volcengine";

interface StoredAsrAuthFile {
  volcengineRealtime?: {
    apiKey?: string;
  };
}

export class DeviceLinkAsrSettingsStore {
  private readonly settingsPath: string;
  private readonly authPath: string;
  private readonly ttsAuthPath: string;
  private current: DeviceLinkAsrSettings;
  private auth: StoredAsrAuthFile;

  constructor(userDataDir: string) {
    this.settingsPath = path.join(userDataDir, "asr-settings.json");
    this.authPath = path.join(userDataDir, "asr-auth.json");
    this.ttsAuthPath = path.join(userDataDir, "tts-auth.json");
    this.current = this.loadSettings();
    this.auth = this.loadAuth();
  }

  getSettings(): DeviceLinkAsrSettings {
    return { ...this.current };
  }

  getCredentialStatus(): DeviceLinkAsrCredentialStatus {
    const ownKey = this.auth.volcengineRealtime?.apiKey;
    const sharedTtsKey = ownKey ? undefined : this.readSharedTtsDoubaoKey();
    return {
      configured: Boolean(ownKey || sharedTtsKey),
      hasApiKey: Boolean(ownKey),
    };
  }

  save(rawInput: unknown): {
    settings: DeviceLinkAsrSettings;
    credentials: DeviceLinkAsrCredentialStatus;
  } {
    if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
      throw new Error("无效的语音识别保存参数");
    }
    const input = rawInput as DeviceLinkAsrSettingsSaveInput;

    if (input.settings !== undefined) {
      if (!input.settings || typeof input.settings !== "object" || Array.isArray(input.settings)) {
        throw new Error("无效的语音识别配置项");
      }
      const merged = {
        ...this.current,
        ...input.settings,
      };
      this.current = parseDeviceLinkAsrSettings(merged, this.current);
      this.writeSettings(this.current);
    }

    if (input.apiKey !== undefined) {
      if (typeof input.apiKey !== "string") {
        throw new Error("API Key 必须是字符串");
      }
      const trimmed = input.apiKey.trim();
      const nextRealtime = { ...this.auth.volcengineRealtime };
      if (trimmed) {
        nextRealtime.apiKey = trimmed;
      } else {
        delete nextRealtime.apiKey;
      }
      this.auth = {
        ...this.auth,
        volcengineRealtime: nextRealtime,
      };
      this.writeAuthAtomically(this.auth);
    }

    return {
      settings: this.getSettings(),
      credentials: this.getCredentialStatus(),
    };
  }

  toRealtimeAsrConfig(): VolcengineRealtimeAsrConfig {
    const apiKey =
      this.auth.volcengineRealtime?.apiKey || this.readSharedTtsDoubaoKey() || "";
    return {
      apiKey,
      endpoint: this.current.endpoint,
      model: DEFAULT_DEVICE_LINK_ASR_MODEL,
      delay: this.current.delay,
      silenceDurationMs: this.current.silenceDurationMs,
      enableItn: this.current.enableItn,
      enablePunc: this.current.enablePunc,
      enableDdc: this.current.enableDdc,
    };
  }

  /** 若 ASR 尚未单独填写密钥，支持自动复用 TTS 3.0 已保存的豆包语音控制台密钥（忽略旧版方舟字段）。 */
  private readSharedTtsDoubaoKey(): string | undefined {
    if (!existsSync(this.ttsAuthPath)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(this.ttsAuthPath, "utf8")) as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const dc = raw.doubaoConsole;
      if (!dc || typeof dc !== "object" || Array.isArray(dc)) return undefined;
      const apiKey = (dc as Record<string, unknown>).apiKey;
      return typeof apiKey === "string" && apiKey.trim() ? apiKey.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  private loadSettings(): DeviceLinkAsrSettings {
    if (!existsSync(this.settingsPath)) {
      return { ...DEFAULT_DEVICE_LINK_ASR_SETTINGS };
    }
    try {
      const raw = JSON.parse(readFileSync(this.settingsPath, "utf8")) as unknown;
      return parseDeviceLinkAsrSettings(raw, DEFAULT_DEVICE_LINK_ASR_SETTINGS);
    } catch {
      return { ...DEFAULT_DEVICE_LINK_ASR_SETTINGS };
    }
  }

  private loadAuth(): StoredAsrAuthFile {
    if (!existsSync(this.authPath)) return {};
    try {
      const raw = JSON.parse(readFileSync(this.authPath, "utf8")) as Record<string, unknown>;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
      const vr = raw.volcengineRealtime;
      if (!vr || typeof vr !== "object" || Array.isArray(vr)) return {};
      const apiKey = (vr as Record<string, unknown>).apiKey;
      return {
        volcengineRealtime: {
          ...(typeof apiKey === "string" && apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        },
      };
    } catch {
      return {};
    }
  }

  private writeSettings(settings: DeviceLinkAsrSettings): void {
    mkdirSync(path.dirname(this.settingsPath), { recursive: true });
    writeFileSync(this.settingsPath, JSON.stringify(settings, null, 2), "utf8");
  }

  /** `0600` 权限临时文件原子重命名落盘，保护用户 API Key。 */
  private writeAuthAtomically(auth: StoredAsrAuthFile): void {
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
