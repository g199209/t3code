import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppState: { addEventListener: () => ({ remove() {} }) },
}));
vi.mock("react-native-reanimated", () => ({ makeMutable: () => ({ set() {} }) }));
vi.mock("../showcase/nativeShowcaseScene", () => ({ getNativeShowcaseScene: () => null }));
vi.mock("expo-file-system", () => ({
  File: class {
    delete() {}
  },
}));
vi.mock("expo-keep-awake", () => ({
  activateKeepAwakeAsync: async () => {},
  deactivateKeepAwake: async () => {},
}));
vi.mock("expo-audio", () => ({
  AudioModule: {},
  RecordingPresets: { HIGH_QUALITY: { ios: {}, android: {} } },
  requestRecordingPermissionsAsync: async () => ({ granted: true }),
  setAudioModeAsync: vi.fn(async () => {}),
  setIsAudioActiveAsync: async () => {},
}));
vi.mock("../../native/voiceRecorder", () => ({ createVoiceRecorder: vi.fn() }));
vi.mock("../../native/voiceTranscription", () => ({ getLocalVoiceTranscriber: async () => null }));
vi.mock("../../state/preferences", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.initial()) };
});
vi.mock("./voiceDestination", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    voiceGrantAtom: Atom.make(null),
    voiceRouteAtom: Atom.make(null),
  };
});

import { setAudioModeAsync } from "expo-audio";
import type { MicrophoneEntry } from "../../lib/microphonePriority";
import { createVoiceRecorder } from "../../native/voiceRecorder";
import { mobilePreferencesAtom } from "../../state/preferences";
import { localVoiceTranscriberAtom, voiceInputAtom } from "./VoiceInputProvider";
import { voiceRouteAtom } from "./voiceDestination";
import { createVoiceInputTarget } from "./voiceInputSession";

it.each(["local", "environment"] as const)(
  "uses the loaded microphone order for %s dictation",
  async (destination) => {
    const registry = AtomRegistry.make();
    const preferences = mobilePreferencesAtom as Atom.Writable<
      AsyncResult.AsyncResult<{
        dictationEnabled?: boolean;
        microphones: ReadonlyArray<MicrophoneEntry>;
      }>,
      AsyncResult.AsyncResult<{
        dictationEnabled?: boolean;
        microphones: ReadonlyArray<MicrophoneEntry>;
      }>
    >;
    registry.set(
      preferences,
      AsyncResult.success({
        dictationEnabled: true,
        microphones: [
          { kind: "builtIn" },
          { kind: "wired" },
          { kind: "bluetooth" },
          { kind: "carPlay" },
        ],
      }),
    );
    // Startup either subscribes to pending preferences or activates audio before they load.
    const startup = Promise.withResolvers<void>();
    vi.mocked(setAudioModeAsync).mockImplementation(async () => startup.resolve());
    const setInput = vi.fn();
    vi.mocked(createVoiceRecorder, { partial: true }).mockReturnValue({
      uri: "file:///voice.m4a",
      prepareToRecordAsync: async () => {},
      record() {},
      stop: async () => {},
      getStatus: () => ({
        canRecord: true,
        isRecording: false,
        durationMillis: 0,
        fileSize: 0,
        mediaServicesDidReset: false,
        url: null,
      }),
      addListener: () => ({ remove() {} }),
      getAvailableInputs: () => [{ uid: "iphone", name: "iPhone", type: "MicrophoneBuiltIn" }],
      setInput,
      release() {},
    });
    const transcriber = {
      prepare: async () => ({ locale: "en-US", transcribe: async () => "" }),
    };
    registry.set(localVoiceTranscriberAtom, transcriber);
    if (destination === "environment") {
      registry.set(voiceRouteAtom as Atom.Writable<{ transcriber: typeof transcriber } | null>, {
        transcriber,
      });
    }
    const { session } = registry.get(voiceInputAtom);
    const subscribe = registry.subscribe.bind(registry);
    using _subscribe = vi
      .spyOn(registry, "subscribe")
      .mockImplementation((atom, listener, options) => {
        if (atom === preferences) startup.resolve();
        return subscribe(atom, listener, options);
      });
    try {
      await session.start(createVoiceInputTarget("draft", () => "", vi.fn(), { start: 0, end: 0 }));
      await startup.promise;
      expect(setAudioModeAsync).toHaveBeenCalledWith(
        expect.objectContaining({ allowsRecording: true, allowBluetoothRecording: false }),
      );
      expect(setInput).toHaveBeenCalledWith("iphone");
      expect(createVoiceRecorder).toHaveBeenLastCalledWith(
        expect.objectContaining({ isMeteringEnabled: true }),
        destination === "local",
      );
    } finally {
      await session.controller.cancel();
      registry.dispose();
    }
  },
);
