const LEVEL_WINDOW_MS = 3_000;
const LEVEL_REFRESH_MS = 500;

export type VoiceInputLevelRange = { readonly min: number; readonly max: number };

export class VoiceInputLevelMeter {
  private readonly readings: Array<{ readonly at: number; readonly decibels: number }> = [];
  private nextRefresh = 0;
  private range: VoiceInputLevelRange | null = null;

  reset(): void {
    this.readings.length = 0;
    this.nextRefresh = 0;
    this.range = null;
  }

  sample(decibels: number | undefined, now: number): VoiceInputLevelRange | null {
    if (decibels !== undefined && Number.isFinite(decibels)) {
      this.readings.push({ at: now, decibels: Math.round(decibels) });
    }
    if (now < this.nextRefresh) return this.range;
    this.nextRefresh = now + LEVEL_REFRESH_MS;
    while (this.readings[0] && this.readings[0].at <= now - LEVEL_WINDOW_MS) {
      this.readings.shift();
    }
    let min = Infinity;
    let max = -Infinity;
    for (const reading of this.readings) {
      min = Math.min(min, reading.decibels);
      max = Math.max(max, reading.decibels);
    }
    if (this.readings.length === 0) this.range = null;
    else if (this.range?.min !== min || this.range.max !== max) this.range = { min, max };
    return this.range;
  }
}

function formatLevel(decibels: number): string {
  return decibels < 0 ? `−${-decibels}` : String(decibels);
}

export function formatVoiceInputLevelRange(range: VoiceInputLevelRange | null): string {
  if (range === null) return "– dBFS";
  const min = formatLevel(range.min);
  return range.min === range.max ? `${min} dBFS` : `${min}…${formatLevel(range.max)} dBFS`;
}
