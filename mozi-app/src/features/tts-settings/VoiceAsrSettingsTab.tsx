import { useEffect, useState } from "react";
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Form,
  Input,
  InputNumber,
  Row,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
} from "antd";
import { bridgeApi } from "@/runtime/bridge";
import {
  DEFAULT_DEVICE_LINK_VOICE_INPUT_STATE,
  type DeviceLinkVoiceInputState,
} from "../../../../shared/device-link";
import {
  DEFAULT_VOICE_ASR_ENDPOINT,
  DEFAULT_VOICE_ASR_SETTINGS,
  type VoiceAsrDelayMode,
  type VoiceAsrSettings,
  type VoiceAsrSettingsView,
} from "../../../../shared/voice";

export interface VoiceAsrSettingsTabProps {
  onCredentialsChanged?: () => void;
}

export function VoiceAsrSettingsTab({ onCredentialsChanged }: VoiceAsrSettingsTabProps) {
  const asrApi = bridgeApi.asr;
  const deviceLinkApi = bridgeApi.deviceLink;

  const [view, setView] = useState<VoiceAsrSettingsView | null>(null);
  const [draft, setDraft] = useState<VoiceAsrSettings>({ ...DEFAULT_VOICE_ASR_SETTINGS });
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [voice, setVoice] = useState<DeviceLinkVoiceInputState>({
    ...DEFAULT_DEVICE_LINK_VOICE_INPUT_STATE,
  });

  useEffect(() => {
    if (!asrApi) return;
    let mounted = true;

    asrApi
      .getState()
      .then((initial) => {
        if (!mounted) return;
        setView(initial);
        setDraft(initial.settings);
      })
      .catch((err) => {
        if (mounted) setErrorText(err instanceof Error ? err.message : String(err));
      });

    const unsubscribeAsr = asrApi.onEvent((evt) => {
      if (!mounted) return;
      if (evt.type === "stateChanged") {
        setView(evt.state);
        setDraft((prev) => (dirty ? prev : evt.state.settings));
      }
    });

    return () => {
      mounted = false;
      unsubscribeAsr();
    };
  }, [asrApi, dirty]);

  useEffect(() => {
    if (!deviceLinkApi) return;
    let mounted = true;

    deviceLinkApi
      .getState()
      .then((initial) => {
        if (!mounted) return;
        setVoice(initial.voiceInput);
      })
      .catch(() => {
        // Ignore preview fetch errors when device link is inactive.
      });

    const unsubscribeDeviceLink = deviceLinkApi.onEvent((evt) => {
      if (!mounted) return;
      if (evt.type === "voiceInput") {
        setVoice(evt.voice);
      } else if (evt.type === "stateChanged") {
        setVoice(evt.state.voiceInput);
      }
    });

    return () => {
      mounted = false;
      unsubscribeDeviceLink();
    };
  }, [deviceLinkApi]);

  if (!asrApi) {
    return (
      <Alert
        type="info"
        showIcon
        message="请在 Mozi 桌面客户端中打开语音配置窗口。"
      />
    );
  }

  if (!view) {
    return (
      <div style={{ padding: "24px 0", textAlign: "center" }}>
        <Typography.Text type="secondary">正在加载语音识别（Realtime ASR）配置…</Typography.Text>
      </div>
    );
  }

  const updateDraft = (patch: Partial<VoiceAsrSettings>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setDirty(true);
    setFeedback(null);
  };

  const handleSave = async (clearKey = false) => {
    setSaving(true);
    setErrorText(null);
    setFeedback(null);
    try {
      const trimmedKey = apiKeyInput.trim();
      const next = await asrApi.saveSettings({
        settings: draft,
        ...(clearKey ? { apiKey: "" } : trimmedKey ? { apiKey: trimmedKey } : {}),
      });
      setView(next);
      setDraft(next.settings);
      setApiKeyInput("");
      setDirty(false);
      setFeedback(clearKey ? "已清除豆包语音 API Key" : "语音识别（Realtime ASR）配置已保存");
      if (clearKey || trimmedKey) {
        onCredentialsChanged?.();
      }
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const voiceStatusTag = (() => {
    switch (voice.status) {
      case "connecting":
        return <Tag color="processing">连接识别服务中…</Tag>;
      case "listening":
        return <Tag color="success">拾音实时转写中</Tag>;
      case "finishing":
        return <Tag color="warning">等待尾句定稿…</Tag>;
      case "error":
        return <Tag color="error">识别异常</Tag>;
      default:
        return <Tag color="default">空闲待命</Tag>;
    }
  })();

  const { credentials } = view;

  return (
    <Space direction="vertical" size={16} style={{ width: "100%" }}>
      {errorText && (
        <Alert
          type="error"
          showIcon
          closable
          message={errorText}
          onClose={() => setErrorText(null)}
        />
      )}

      <Card
        size="small"
        title={
          <Space size={8} wrap>
            <span>语音输入识别（豆包语音 Realtime ASR）</span>
            {voiceStatusTag}
            {credentials.configured ? (
              <Tag color="success">
                {credentials.sharedFromTts ? "已复用语音合成 API Key" : "API Key 已配置"}
              </Tag>
            ) : (
              <Tag color="warning">未配置 API Key</Tag>
            )}
          </Space>
        }
        extra={
          <Switch
            aria-label="语音输入识别开关"
            size="small"
            checked={draft.enabled}
            checkedChildren="转写开启"
            unCheckedChildren="转写关闭"
            onChange={(checked) => {
              updateDraft({ enabled: checked });
            }}
          />
        }
      >
        <Space direction="vertical" size={14} style={{ width: "100%" }}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            接收语音采集流（16kHz S16LE），通过豆包实时语音识别（
            <code>seed-asr-realtime-2.0</code>）实时流式上屏到智能对话输入框。与语音合成 3.0
            同源使用「豆包语音控制台 API Key」，任一处配置即可自动共用。
          </Typography.Text>

          {voice.status === "error" && voice.errorMessage && (
            <Alert type="error" showIcon message={voice.errorMessage} />
          )}

          <div
            style={{
              padding: "10px 12px",
              borderRadius: 8,
              border: "1px solid rgba(128,128,128,0.2)",
              background: "rgba(128,128,128,0.06)",
            }}
          >
            <Space size={[16, 4]} wrap style={{ marginBottom: 6, fontSize: 12 }}>
              <Typography.Text type="secondary">
                本轮已收音频：
                <Typography.Text strong>
                  {(voice.audioBytes / 1024).toFixed(1)} KB
                </Typography.Text>
                {voice.audioDurationMs > 0
                  ? ` (${(voice.audioDurationMs / 1000).toFixed(1)}s)`
                  : ""}
              </Typography.Text>
              {voice.remoteAddress && (
                <Typography.Text type="secondary">
                  来源设备：<Typography.Text code>{voice.remoteAddress}</Typography.Text>
                </Typography.Text>
              )}
            </Space>
            <div style={{ minHeight: 22, fontSize: 13, lineHeight: 1.6 }}>
              {voice.combinedText ? (
                <>
                  <Typography.Text>{voice.completedText}</Typography.Text>
                  {voice.partialText && (
                    <Typography.Text type="secondary" italic>
                      {voice.partialText}
                    </Typography.Text>
                  )}
                </>
              ) : (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  等待语音采集开始说话，识别文字将在此实时预览并同步写入对话输入框…
                </Typography.Text>
              )}
            </div>
          </div>

          <Form layout="vertical" size="small">
            <Row gutter={12}>
              <Col xs={24} md={14}>
                <Form.Item
                  label="豆包语音控制台 API Key（X-Api-Key，0600 权限存储）"
                  extra={
                    credentials.sharedFromTts
                      ? "当前已自动共享「语音合成（TTS）」中配置的豆包语音 API Key；如需单独指定可在上方填入覆盖。"
                      : credentials.configured
                        ? "已安全保存密钥；留空点击保存将保持现有密钥不变。"
                        : "请在「火山引擎豆包语音控制台 > API Key 管理」获取并确保已开通流式语音识别 2.0。"
                  }
                  style={{ marginBottom: 12 }}
                >
                  <Space.Compact style={{ width: "100%" }}>
                    <Input.Password
                      aria-label="豆包语音 API Key"
                      placeholder={
                        credentials.configured
                          ? "••••••••••••••••（已配置，输入新值可覆盖）"
                          : "输入豆包语音控制台 API Key"
                      }
                      value={apiKeyInput}
                      onChange={(e) => {
                        setApiKeyInput(e.target.value);
                        setDirty(true);
                        setFeedback(null);
                      }}
                    />
                    {credentials.hasApiKey && (
                      <Button
                        danger
                        loading={saving}
                        onClick={() => {
                          void handleSave(true);
                        }}
                      >
                        清除密钥
                      </Button>
                    )}
                  </Space.Compact>
                </Form.Item>
              </Col>

              <Col xs={12} md={5}>
                <Form.Item label="延迟与准确率档位" style={{ marginBottom: 12 }}>
                  <Select<VoiceAsrDelayMode>
                    aria-label="识别延迟档位"
                    value={draft.delay}
                    options={[
                      { value: "low", label: "low · 低延迟优先" },
                      { value: "medium", label: "medium · 均衡推荐" },
                      { value: "high", label: "high · 高准确率" },
                    ]}
                    onChange={(val) => updateDraft({ delay: val })}
                  />
                </Form.Item>
              </Col>

              <Col xs={12} md={5}>
                <Form.Item label="VAD 断句静音 (ms)" style={{ marginBottom: 12 }}>
                  <InputNumber
                    aria-label="VAD 断句静音阈值"
                    min={100}
                    max={5000}
                    step={100}
                    precision={0}
                    style={{ width: "100%" }}
                    value={draft.silenceDurationMs}
                    onChange={(val) => {
                      if (typeof val === "number") {
                        updateDraft({ silenceDurationMs: val });
                      }
                    }}
                  />
                </Form.Item>
              </Col>
            </Row>

            <Form.Item label="Realtime WebSocket 接入地址" style={{ marginBottom: 10 }}>
              <Input
                aria-label="Realtime WebSocket 接入地址"
                placeholder={DEFAULT_VOICE_ASR_ENDPOINT}
                value={draft.endpoint}
                onChange={(e) => updateDraft({ endpoint: e.target.value })}
              />
            </Form.Item>

            <Space size={[16, 8]} wrap style={{ marginBottom: 12 }}>
              <Checkbox
                checked={draft.enablePunc}
                onChange={(e) => updateDraft({ enablePunc: e.target.checked })}
              >
                自动标点
              </Checkbox>
              <Checkbox
                checked={draft.enableItn}
                onChange={(e) => updateDraft({ enableItn: e.target.checked })}
              >
                数字与日期规整 (ITN)
              </Checkbox>
              <Checkbox
                checked={draft.enableDdc}
                onChange={(e) => updateDraft({ enableDdc: e.target.checked })}
              >
                语义顺滑（去除停顿/重复语气词）
              </Checkbox>
              <Checkbox
                checked={draft.autoSendToChat}
                onChange={(e) => updateDraft({ autoSendToChat: e.target.checked })}
              >
                停止采集定稿后自动发送给 Mozi
              </Checkbox>
            </Space>

            <Space align="center">
              <Button
                type="primary"
                loading={saving}
                disabled={!dirty && !apiKeyInput.trim()}
                onClick={() => {
                  void handleSave(false);
                }}
              >
                保存语音识别配置
              </Button>
              {(dirty || apiKeyInput.trim().length > 0) && (
                <Button
                  onClick={() => {
                    setDraft(view.settings);
                    setApiKeyInput("");
                    setDirty(false);
                    setFeedback(null);
                  }}
                >
                  重置修改
                </Button>
              )}
              {feedback && <Typography.Text type="success">{feedback}</Typography.Text>}
            </Space>
          </Form>
        </Space>
      </Card>
    </Space>
  );
}
