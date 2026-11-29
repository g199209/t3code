import { AudioModule } from "expo-audio";
import { createLiveVoiceRecorder } from "./voiceTranscription.android";

export function createVoiceRecorder(
  options: ConstructorParameters<typeof AudioModule.AudioRecorder>[0],
  streamToLocal: boolean,
) {
  return createLiveVoiceRecorder(streamToLocal) ?? new AudioModule.AudioRecorder(options);
}
