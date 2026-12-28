import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";

import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { groupAndroidChatItems, type AndroidChatGroupItem } from "./android-chat-groups";

const EMPTY_EXPANSION: Readonly<Record<string, boolean>> = {};

type ListInput = Pick<Parameters<typeof groupAndroidChatItems>[0], "items" | "projectScopes">;

export function useAndroidChatList({
  enabled,
  items,
  projectScopes,
}: ListInput & { readonly enabled: boolean }) {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const loaded = AsyncResult.isSuccess(preferences);
  const expansion = (loaded ? preferences.value.androidChatGroups : undefined) ?? EMPTY_EXPANSION;
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const toggle = (item: AndroidChatGroupItem) => {
    void savePreferences({
      transform: (current) => {
        const next = { ...current.androidChatGroups };
        if (next[item.key] === false) delete next[item.key];
        else next[item.key] = false;
        return { androidChatGroups: next };
      },
    });
  };
  return {
    items: enabled
      ? groupAndroidChatItems({
          items,
          projectScopes,
          expansion,
          preferencesLoaded: loaded,
          unknownProjectLabel: gt`Unknown project`,
        })
      : items,
    toggle,
  };
}
