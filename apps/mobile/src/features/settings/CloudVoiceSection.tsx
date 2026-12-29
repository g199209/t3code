import { T, useGT, useMessages, plural, part } from "gt-react-native";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { cloudSpeechDisclosure } from "@t3tools/shared/speechCopy";
import {
  setCloudSpeechKey,
  type CloudSpeechProviderConfigInput,
} from "@t3tools/client-runtime/voice-input";
import { OpenRouterSignIn } from "./OpenRouterSignIn";
import { VoiceStatusRow } from "./VoiceModelSection";
import { CatalogPicker } from "./CatalogPicker";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  configuredSecretSources,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { VoiceTranscriptionDestination } from "@t3tools/contracts/settings";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import {
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechProvider,
  CloudSpeechApiKey,
  CustomCloudSpeechBaseUrl,
  CustomCloudSpeechModel,
  DEFAULT_DOUBAO_RESOURCE_ID,
  DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL,
  DOUBAO_RESOURCE_IDS,
  DoubaoResourceId,
  type CloudSpeechModelId,
  type CloudSpeechModel,
} from "@t3tools/contracts/speech";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { type ReactNode, useState } from "react";
import { ScrollView, TextInput, View } from "react-native";
import { Sheet } from "../../components/ui/Sheet";
import * as Dialog from "../../components/ui/Dialog";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Chip } from "../../components/ui/Chip";
import { ListSection } from "../../components/ui/ListSection";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import {
  chooseVoiceDestination,
  pendingCloudVoiceChoice,
  cloudVoiceConnectionAtom,
  cloudVoiceKeysAtom,
  cloudVoiceModelsAtom,
  runSpeech,
} from "../voice-input/voiceDestination";

type CloudDestination = Extract<VoiceTranscriptionDestination, { kind: "cloud" }>;
type Props = { environment: EnvironmentPresentation; active: CloudDestination | null };
const isApiKey = Schema.is(CloudSpeechApiKey);
const isDoubaoResourceId = Schema.is(DoubaoResourceId);
const isCustomBaseUrl = Schema.is(CustomCloudSpeechBaseUrl);
const isCustomModel = Schema.is(CustomCloudSpeechModel);

function cloudDestinationDetail(
  environment: EnvironmentPresentation,
  active: CloudDestination,
): string {
  if (active.provider === "openrouter") return ` · ${active.model}`;
  if (active.provider === "doubao") {
    const resourceId =
      environment.serverConfig?.settings.cloudSpeechConfig?.doubaoResourceId?.trim() ||
      DEFAULT_DOUBAO_RESOURCE_ID;
    return ` · ${resourceId}`;
  }
  if (active.provider === "custom") {
    const model = environment.serverConfig?.settings.cloudSpeechConfig?.customModel?.trim();
    return model ? ` · ${model}` : "";
  }
  return "";
}

/** The cloud method row for one environment; opens the provider sheet. */
export function CloudVoiceChoice({
  environment,
  active,
  open,
  onOpenChange,
}: Props & { open: boolean; onOpenChange: (open: boolean) => void }) {
  const gt = useGT();
  const usable = useAtomValue(cloudVoiceConnectionAtom(environment.environmentId)) !== null;
  return (
    <>
      <ListChoiceRow
        label={gt`Cloud provider`}
        description={
          active
            ? `${CLOUD_SPEECH_LABELS[active.provider]}${cloudDestinationDetail(environment, active)}`
            : usable
              ? gt`Use your own API key`
              : gt`Not connected`
        }
        selected={active !== null}
        disabled={!usable}
        onPress={() => onOpenChange(true)}
      />
      {open && (
        <CloudVoiceSheet
          environment={environment}
          active={active}
          onClose={() => onOpenChange(false)}
        />
      )}
    </>
  );
}

/** The status line for a cloud destination: which provider transcribes, and through what. */
export function CloudVoiceStatus({ environment, active }: Props & { active: CloudDestination }) {
  const gt = useGT();
  const usable = useAtomValue(cloudVoiceConnectionAtom(environment.environmentId)) !== null;
  return (
    <VoiceStatusRow
      label={`${CLOUD_SPEECH_LABELS[active.provider]}${cloudDestinationDetail(environment, active)}`}
      description={
        usable
          ? gt`Audio is sent through ${{ environment: environment.label }} using its API key.`
          : gt`Not connected`
      }
    />
  );
}

function ModelPicker({
  models,
  value,
  current,
  disabled,
  onChange,
}: {
  models: ReadonlyArray<CloudSpeechModel>;
  value: string;
  /** The grant's model, flagged when the catalog no longer lists it. */
  current: string | undefined;
  disabled: boolean;
  onChange: (model: CloudSpeechModelId) => void;
}) {
  const gt = useGT();
  const delisted = current !== undefined && !models.some((model) => model.id === current);
  return (
    <CatalogPicker
      items={models}
      value={value}
      disabled={disabled}
      onChange={(model) => onChange(model.id)}
      title={gt`Model`}
      footer={
        delisted
          ? gt`${{ provider: "OpenRouter" }} no longer lists ${{ model: current }}. Dictation stays off until you choose another model.`
          : undefined
      }
      searchLabel={gt`Search ${{ provider: "OpenRouter" }} models`}
      placeholder={gt`Search transcription models`}
      empty={<T>No transcription model matches.</T>}
      showAllLabel={(count) =>
        gt`${plural({ count }, { one: part`Show all ${{ count }} models`, other: part`Show all ${{ count }} models` })}`
      }
    />
  );
}

/** A hairline above a row that has no `separated` prop of its own. */
function Separated({ children }: { children: ReactNode }) {
  return <View className="border-t border-border-subtle">{children}</View>;
}

/** The provider sheet: pick a provider, add or replace its key, and choose an OpenRouter model. */
export function CloudVoiceSheet({ environment, active, onClose }: Props & { onClose: () => void }) {
  const gt = useGT();
  const messages = useMessages();
  const id = environment.environmentId;
  const connection = useAtomValue(cloudVoiceConnectionAtom(id));
  const keys = useAtomValue(cloudVoiceKeysAtom(id));
  const reload = useAtomRefresh(cloudVoiceKeysAtom(id));
  const canManage = useEnvironmentScope(id, AuthSettingsWriteScope);
  const canUseReferences = useEnvironmentScope(id, AuthProvidersManageScope);
  const [editing, setEditing] = useState<{
    provider: CloudSpeechProvider;
    enable: boolean;
  } | null>(null);
  const catalogAtom = cloudVoiceModelsAtom(active?.provider === "openrouter" ? id : null);
  const models = useAtomValue(catalogAtom);
  const reloadModels = useAtomRefresh(catalogAtom);
  const [draft, setDraft] = useState("");
  const [resourceIdDraft, setResourceIdDraft] = useState(DEFAULT_DOUBAO_RESOURCE_ID);
  const [customBaseUrlDraft, setCustomBaseUrlDraft] = useState("");
  const [customModelDraft, setCustomModelDraft] = useState("");
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const sources =
    canUseReferences &&
    hasFeatureFlag(environment.serverConfig, "secretProviders") &&
    environment.serverConfig?.secretReferences
      ? configuredSecretSources(environment.serverConfig.settings.secretProviders, messages)
      : [];
  const source = sources.find((candidate) => candidate.id === sourceId);
  const credential =
    sourceId !== null
      ? source && secretRequestReference(source, draft)
      : isApiKey(draft.trim())
        ? draft.trim()
        : undefined;
  const [saving, setSaving] = useState(false);
  const activeModel = active?.provider === "openrouter" ? active.model : undefined;
  // The model is chosen on this page once OpenRouter is set up; it starts at the default.
  const routedModel = activeModel ?? DEFAULT_OPENROUTER_TRANSCRIPTION_MODEL;
  const enable = (commit: () => void) => {
    try {
      commit();
    } catch {
      Dialog.alert(
        gt`Could not enable cloud dictation`,
        gt`Check device storage and choose the provider again.`,
      );
    }
  };
  const edit = (provider: CloudSpeechProvider, enable: boolean) => {
    const stored = environment.serverConfig?.settings.cloudSpeechCredentials?.[provider];
    const config = environment.serverConfig?.settings.cloudSpeechConfig;
    const ref =
      isSecretReference(stored) && sources.some((candidate) => candidate.id === stored.provider)
        ? stored
        : null;
    setSourceId(ref?.provider ?? null);
    setDraft(ref?.reference ?? "");
    setResourceIdDraft(config?.doubaoResourceId?.trim() || DEFAULT_DOUBAO_RESOURCE_ID);
    setCustomBaseUrlDraft(config?.customBaseUrl?.trim() ?? "");
    setCustomModelDraft(config?.customModel?.trim() ?? "");
    setEditing({ provider, enable });
  };
  const reset = () => {
    setDraft("");
    setEditing(null);
  };
  const changeKey = async (
    provider: CloudSpeechProvider,
    value: SettingsSecretValue | null | undefined,
    chosen?: CloudSpeechModelId,
    config?: CloudSpeechProviderConfigInput,
  ) => {
    if (!connection || !canManage || saving) return;
    const isRemoval = value === null && (provider !== "custom" || config?.baseUrl === null);
    const commit =
      !isRemoval && (editing?.enable || (chosen !== undefined && chosen !== activeModel))
        ? pendingCloudVoiceChoice(id, provider, chosen)
        : null;
    setSaving(true);
    try {
      await runSpeech(setCloudSpeechKey(connection, provider, value, config));
    } catch {
      setSaving(false);
      Dialog.alert(
        gt`Could not update the API key`,
        gt`Check the environment connection and your settings permissions.`,
      );
      return;
    }
    setSaving(false);
    if (commit) enable(commit);
    reload();
    onClose();
  };
  const catalog = AsyncResult.isSuccess(models) ? (models.value?.models ?? null) : null;
  const content = (() => {
    if (!AsyncResult.isSuccess(keys) || !keys.value || !connection)
      return (
        <ListSection>
          <ListActionRow
            label={
              !connection
                ? gt`Environment not connected`
                : keys._tag === "Failure"
                  ? gt`Could not load keys · Retry`
                  : gt`Checking API keys…`
            }
            disabled={!connection || keys._tag !== "Failure"}
            onPress={reload}
          />
        </ListSection>
      );
    const saved = keys.value;
    if (!editing)
      return (
        <>
          <ListSection
            footer={gt`Audio is sent through ${{ environment: environment.label }} using its API key.`}
          >
            {CloudSpeechProvider.literals.map((provider, index) => {
              const label = CLOUD_SPEECH_LABELS[provider];
              const routed = provider === "openrouter";
              const key = saved[provider];
              const isActive = active?.provider === provider;
              return (
                <ListChoiceRow
                  key={provider}
                  label={label}
                  leading={
                    <ProviderIcon provider={provider === "openai" ? "codex" : provider} size={20} />
                  }
                  selected={isActive}
                  separated={index > 0}
                  disabled={key === undefined || (!key && !canManage) || saving}
                  description={
                    key === undefined
                      ? gt`Update the environment to use this provider`
                      : isActive && key && canManage
                        ? gt`Tap to manage key`
                        : key
                          ? gt`API key saved`
                          : canManage
                            ? gt`Add an API key to use this provider`
                            : gt`Ask an environment administrator to add an API key`
                  }
                  onPress={() => {
                    if (!key) return edit(provider, true);
                    if (isActive) {
                      if (canManage) edit(provider, false);
                      return;
                    }
                    Dialog.confirm({
                      title: gt`Use ${{ provider: label }} for dictation?`,
                      message: gt`${{ disclosure: cloudSpeechDisclosure(provider, environment.label, messages) }} Select This device to stop sharing.`,
                      confirmText: gt`Use ${{ provider: label }}`,
                      onConfirm: () =>
                        enable(
                          pendingCloudVoiceChoice(id, provider, routed ? routedModel : undefined),
                        ),
                    });
                  }}
                />
              );
            })}
          </ListSection>
          {active?.provider === "openrouter" &&
            (catalog ? (
              <ModelPicker
                models={catalog}
                value={routedModel}
                current={activeModel}
                disabled={saving}
                onChange={(next) => {
                  if (next !== activeModel)
                    enable(() => chooseVoiceDestination(id, "openrouter", next));
                }}
              />
            ) : (
              <ListSection title={gt`Model`}>
                <ListActionRow
                  label={
                    AsyncResult.isFailure(models)
                      ? gt`Could not load models · Retry`
                      : gt`Loading transcription models…`
                  }
                  disabled={!AsyncResult.isFailure(models)}
                  onPress={reloadModels}
                />
              </ListSection>
            ))}
        </>
      );

    const provider = editing.provider;
    const label = CLOUD_SPEECH_LABELS[provider];
    const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
    const routed = provider === "openrouter";
    const isDoubao = provider === "doubao";
    const isCustom = provider === "custom";
    const disclosure = cloudSpeechDisclosure(provider, environment.label, messages);
    const key = saved[provider];
    const isActive = active?.provider === provider;
    const original = environment.serverConfig?.settings.cloudSpeechCredentials?.[provider];
    const savedConfig = environment.serverConfig?.settings.cloudSpeechConfig;
    const savedResourceId = savedConfig?.doubaoResourceId?.trim() || DEFAULT_DOUBAO_RESOURCE_ID;
    const savedCustomBaseUrl = savedConfig?.customBaseUrl?.trim() ?? "";
    const savedCustomModel = savedConfig?.customModel?.trim() ?? "";
    const keyChanged =
      credential !== undefined &&
      !(
        isSecretReference(credential) &&
        isSecretReference(original) &&
        original.provider === credential.provider &&
        original.reference === credential.reference
      );
    const trimmedResourceId = resourceIdDraft.trim();
    const resourceIdValid = isDoubaoResourceId(trimmedResourceId);
    const resourceIdChanged = isDoubao && trimmedResourceId !== savedResourceId;
    const trimmedCustomBaseUrl = customBaseUrlDraft.trim();
    const trimmedCustomModel = customModelDraft.trim();
    const customConfigValid =
      isCustomBaseUrl(trimmedCustomBaseUrl) && isCustomModel(trimmedCustomModel);
    const customConfigChanged =
      isCustom &&
      (trimmedCustomBaseUrl !== savedCustomBaseUrl || trimmedCustomModel !== savedCustomModel);
    const customKeyInvalid = isCustom && draft.trim() !== "" && !credential;
    const routedReady =
      (draft.trim() ? credential !== undefined : Boolean(key)) && (!isActive || keyChanged);
    const doubaoReady =
      resourceIdValid &&
      (draft.trim() ? credential !== undefined : Boolean(key)) &&
      (!isActive || keyChanged || resourceIdChanged);
    const customReady =
      customConfigValid && !customKeyInvalid && (!isActive || customConfigChanged || keyChanged);
    const saveRouted = () => {
      if (!routedReady) return;
      if (credential !== undefined && keyChanged)
        return void changeKey(provider, credential, routedModel);
      if (!isActive) enable(() => chooseVoiceDestination(id, provider, routedModel));
      onClose();
    };
    const submit = () => {
      if (routed) {
        saveRouted();
      } else if (isDoubao) {
        if (!doubaoReady) return;
        const keyValue = keyChanged ? credential : undefined;
        if (keyValue !== undefined || resourceIdChanged) {
          void changeKey(provider, keyValue, undefined, { resourceId: trimmedResourceId });
          return;
        }
        if (!isActive) enable(() => chooseVoiceDestination(id, provider));
        onClose();
      } else if (isCustom) {
        if (!customReady) return;
        const keyValue = keyChanged ? credential : undefined;
        if (keyValue !== undefined || customConfigChanged || !key) {
          void changeKey(provider, keyValue, undefined, {
            baseUrl: trimmedCustomBaseUrl,
            model: trimmedCustomModel,
          });
          return;
        }
        if (!isActive) enable(() => chooseVoiceDestination(id, provider));
        onClose();
      } else if (credential) {
        void changeKey(provider, credential);
      }
    };
    const keyFooter =
      draft && !credential
        ? (source?.invalidReferenceMessage ?? gt`Enter a valid API key.`)
        : isDoubao
          ? gt`Supports either a Volcengine API key or legacy AppID:AccessToken.`
          : isCustom
            ? gt`Optional Bearer token for your custom STT server.`
            : routed
              ? key && !credential
                ? gt`Uses the API key saved on this environment. The model choice applies only to this device.`
                : undefined
              : editing.enable
                ? undefined
                : gt`Updates the ${{ company }} key on ${{ environment: environment.label }}. Your dictation destination stays the same.`;
    const submitDisabled = routed
      ? !routedReady
      : isDoubao
        ? !doubaoReady
        : isCustom
          ? !customReady
          : !credential;
    return (
      <>
        <Text className="px-2 text-sm text-foreground-muted">{disclosure}</Text>
        {canManage && isDoubao ? (
          <ListSection title={gt`Resource ID`}>
            <View className="gap-3 px-4 py-3">
              <View className="flex-row flex-wrap gap-2">
                {DOUBAO_RESOURCE_IDS.map((preset) => (
                  <Chip
                    key={preset.id}
                    label={preset.id}
                    size="small"
                    selected={trimmedResourceId === preset.id}
                    disabled={saving}
                    onPress={() => setResourceIdDraft(preset.id)}
                  />
                ))}
              </View>
              <TextInput
                accessibilityLabel={gt`Doubao resource ID`}
                placeholder={DEFAULT_DOUBAO_RESOURCE_ID}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                editable={!saving}
                value={resourceIdDraft}
                onChangeText={setResourceIdDraft}
                className="rounded-lg bg-background px-3 py-2 text-foreground"
              />
            </View>
          </ListSection>
        ) : null}
        {canManage && isCustom ? (
          <ListSection
            title={gt`Custom STT endpoint`}
            footer={gt`Appends /audio/transcriptions automatically unless already included.`}
          >
            <View className="gap-3 px-4 py-3">
              <TextInput
                accessibilityLabel={gt`Custom STT base URL`}
                placeholder="http://127.0.0.1:8000/v1"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                keyboardType="url"
                editable={!saving}
                value={customBaseUrlDraft}
                onChangeText={setCustomBaseUrlDraft}
                className="rounded-lg bg-background px-3 py-2 text-foreground"
              />
              <TextInput
                accessibilityLabel={gt`Custom STT model`}
                // oxlint-disable-next-line t3code/no-untranslated-copy -- example model id stays untranslated
                placeholder="FireRedASR2-LLM"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                editable={!saving}
                value={customModelDraft}
                onChangeText={setCustomModelDraft}
                className="rounded-lg bg-background px-3 py-2 text-foreground"
              />
            </View>
          </ListSection>
        ) : null}
        {canManage ? (
          <ListSection title={isCustom ? gt`API key (optional)` : gt`API key`} footer={keyFooter}>
            <View className="gap-3 px-4 py-3">
              {routed && connection && (
                <OpenRouterSignIn
                  prepared={connection}
                  onSignedIn={() => {
                    reload();
                    if (editing.enable)
                      enable(pendingCloudVoiceChoice(id, "openrouter", routedModel));
                    onClose();
                  }}
                />
              )}
              {sources.length > 0 && (
                <View className="flex-row flex-wrap gap-2">
                  <Chip
                    label={gt({ context: "enter the secret value directly" })`Value`}
                    size="small"
                    selected={sourceId === null}
                    disabled={saving}
                    onPress={() => {
                      setDraft("");
                      setSourceId(null);
                    }}
                  />
                  {sources.map((candidate) => (
                    <Chip
                      key={candidate.id}
                      label={candidate.label}
                      size="small"
                      selected={sourceId === candidate.id}
                      disabled={saving}
                      onPress={() => {
                        setDraft("");
                        setSourceId(candidate.id);
                      }}
                    />
                  ))}
                </View>
              )}
              <TextInput
                key={sourceId ?? "literal"}
                accessibilityLabel={
                  sourceId
                    ? gt`${{ provider: label }} API key reference`
                    : gt`${{ provider: label }} API key`
                }
                placeholder={
                  source?.referencePlaceholder ??
                  (key ? gt`Saved key · enter a new one to replace` : gt`API key`)
                }
                secureTextEntry={sourceId === null}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                textContentType="none"
                importantForAutofill="no"
                maxLength={4096}
                editable={!saving}
                returnKeyType="done"
                onSubmitEditing={submit}
                value={draft}
                onChangeText={setDraft}
                className="rounded-lg bg-background px-3 py-2 text-foreground"
              />
            </View>
          </ListSection>
        ) : null}
        {canManage || routed ? (
          <ListSection>
            {routed && !key && !canManage ? (
              <ListActionRow
                label={gt`Ask an administrator to add an ${{ provider: "OpenRouter" }} key`}
                disabled
                onPress={() => {}}
              />
            ) : (
              <ListActionRow
                label={
                  routed || isDoubao || isCustom
                    ? isActive
                      ? gt`Save`
                      : gt`Save and enable`
                    : editing.enable
                      ? gt`Save and enable`
                      : gt`Save key`
                }
                loading={saving}
                disabled={submitDisabled}
                onPress={submit}
              />
            )}
            {key && canManage ? (
              <Separated>
                <ListActionRow
                  tone="danger"
                  label={
                    isCustom
                      ? gt`Remove endpoint from environment`
                      : gt`Remove key from environment`
                  }
                  disabled={saving}
                  onPress={() =>
                    Dialog.confirm({
                      title: isCustom
                        ? gt`Remove the custom STT endpoint from ${{ environment: environment.label }}?`
                        : gt`Remove the ${{ provider: label }} key from ${{ environment: environment.label }}?`,
                      message: gt`Everyone using it for dictation will lose access.`,
                      confirmText: isCustom ? gt`Remove endpoint` : gt`Remove key`,
                      destructive: true,
                      onConfirm: () =>
                        void changeKey(
                          provider,
                          null,
                          undefined,
                          isCustom ? { baseUrl: null, model: null } : undefined,
                        ),
                    })
                  }
                />
              </Separated>
            ) : null}
          </ListSection>
        ) : null}
        <ListSection>
          <ListActionRow label={gt`Back to providers`} disabled={saving} onPress={reset} />
        </ListSection>
      </>
    );
  })();
  return (
    <Sheet
      title={editing ? CLOUD_SPEECH_LABELS[editing.provider] : gt`Cloud providers`}
      onClose={onClose}
      dismissDisabled={saving}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        {content}
      </ScrollView>
    </Sheet>
  );
}
