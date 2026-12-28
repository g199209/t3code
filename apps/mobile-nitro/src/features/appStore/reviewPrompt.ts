import { createReviewPrompt } from "@t3tools/client-runtime/app-store";
import { SHOW_UPSTREAM_SERVICES } from "@t3tools/shared/forkFeatures";

import { t3Platform } from "../../platform/native.ts";
import {
  preferencesLoadedAtom,
  readPreferences,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";

export const reviewPrompt = createReviewPrompt({
  load: () =>
    appAtomRegistry.get(preferencesLoadedAtom) ? readPreferences().reviewPrompt : undefined,
  save: (history) => void savePreferences({ reviewPrompt: history }),
  requestReview: () => {
    if (!SHOW_UPSTREAM_SERVICES) return Promise.resolve();
    return t3Platform().requestReview();
  },
});
