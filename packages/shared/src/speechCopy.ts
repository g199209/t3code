import { CLOUD_SPEECH_PROVIDER_NAMES, type CloudSpeechProvider } from "@t3tools/contracts/speech";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** @public */
export function cloudSpeechDisclosure(
  provider: CloudSpeechProvider,
  environment: string,
  resolve: M = mSource,
) {
  if (provider === "openrouter") {
    return resolve(
      msg`After you stop, ${{ environment }} sends the recording to OpenRouter. OpenRouter chooses who runs your model. T3 requests zero data retention; your OpenRouter account may allow safety retention.`,
    );
  }
  if (provider === "custom") {
    return resolve(
      msg`After you stop, ${{ environment }} sends your recording and vocabulary hints, including project names, to your configured OpenAI-compatible STT endpoint.`,
    );
  }
  return resolve(
    msg`After you stop, ${{ environment }} sends your recording and vocabulary hints, including project names, to ${{ provider: CLOUD_SPEECH_PROVIDER_NAMES[provider] }}.`,
  );
}
