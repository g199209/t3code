import type { VoiceInputLevelRange } from "@t3tools/client-runtime/voice-input";
import { expect, it } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ComposerSpeechRecordingPill } from "./ComposerSpeechButton";

function recordingPill(levelRange: VoiceInputLevelRange | null) {
  return (
    <div style={{ width: 220 }}>
      <SharedTooltipProvider>
        <ComposerSpeechRecordingPill
          size="compact"
          state={{ phase: "recording", error: null, errorAction: null }}
          progress={null}
          level={0.2}
          levelRange={levelRange}
          onStart={() => {}}
          onStop={() => {}}
          onCancel={() => {}}
          onSkipPostProcessing={() => {}}
        />
      </SharedTooltipProvider>
    </div>
  );
}

it("shows the measured level beside the recording controls in a compact composer", async () => {
  await using screen = await render(recordingPill(null));
  const readout = screen.getByRole("status", { name: "Microphone input level" });
  await expect.element(readout).toHaveTextContent("– dBFS");

  await screen.rerender(recordingPill({ min: -160, max: -24 }));
  await expect.element(readout).toHaveTextContent("−160…−24 dBFS");
  const readoutBounds = readout.element().getBoundingClientRect();
  const finishBounds = screen
    .getByRole("button", { name: "Finish voice input" })
    .element()
    .getBoundingClientRect();
  expect(readoutBounds.right).toBeLessThan(finishBounds.left);
});
