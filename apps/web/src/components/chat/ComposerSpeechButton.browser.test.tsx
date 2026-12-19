import type { VoiceInputLevelRange } from "@t3tools/client-runtime/voice-input";
import { expect, it } from "vite-plus/test";
import "~/index.css";
import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ComposerSpeechControls, VoiceLevelRangeReadout } from "./ComposerSpeechButton";

function recordingControls(levelRange: VoiceInputLevelRange | null) {
  return (
    <div style={{ width: 220 }} className="flex items-center gap-1.5">
      <SharedTooltipProvider>
        <VoiceLevelRangeReadout levelRange={levelRange} />
        <ComposerSpeechControls
          size="compact"
          state={{ phase: "recording", error: null, errorAction: null }}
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
  await using screen = await render(recordingControls(null));
  const readout = screen.getByRole("status", { name: "Microphone input level" });
  await expect.element(readout).toHaveTextContent("– dBFS");

  await screen.rerender(recordingControls({ min: -160, max: -24 }));
  await expect.element(readout).toHaveTextContent("−160…−24 dBFS");
  const readoutBounds = readout.element().getBoundingClientRect();
  const stopBounds = screen
    .getByRole("button", { name: "Stop voice input" })
    .element()
    .getBoundingClientRect();
  expect(readoutBounds.right).toBeLessThan(stopBounds.left);
});
