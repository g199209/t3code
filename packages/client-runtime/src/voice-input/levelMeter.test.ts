import { expect, it } from "vite-plus/test";
import { formatVoiceInputLevelRange, VoiceInputLevelMeter } from "./levelMeter.ts";

it("shows the recent measured range and clears readings between recordings", () => {
  const meter = new VoiceInputLevelMeter();

  expect(formatVoiceInputLevelRange(meter.sample(undefined, 0))).toBe("– dBFS");
  expect(formatVoiceInputLevelRange(meter.sample(-160, 500))).toBe("−160 dBFS");
  expect(formatVoiceInputLevelRange(meter.sample(-23.6, 1_000))).toBe("−160…−24 dBFS");
  expect(formatVoiceInputLevelRange(meter.sample(-41.2, 3_500))).toBe("−41…−24 dBFS");
  expect(formatVoiceInputLevelRange(meter.sample(undefined, 6_500))).toBe("– dBFS");

  expect(formatVoiceInputLevelRange(meter.sample(-15, 7_000))).toBe("−15 dBFS");
  meter.reset();
  expect(formatVoiceInputLevelRange(meter.sample(undefined, 7_100))).toBe("– dBFS");
  expect(formatVoiceInputLevelRange(meter.sample(-38, 7_600))).toBe("−38 dBFS");
});
