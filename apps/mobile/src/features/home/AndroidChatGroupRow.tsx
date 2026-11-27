import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { RowPressable } from "../../components/ui/RowPressable";
import { cn } from "../../lib/cn";
import {
  ThreadListV2SettledShelfHeader,
  ThreadListV2ShowMoreRow,
} from "../threads/thread-list-v2-items";
import type {
  AndroidChatGroupItem,
  AndroidChatListItem,
  AndroidChatOlderItem,
} from "./android-chat-groups";

export function AndroidChatGroupRow(props: {
  readonly item: AndroidChatListItem;
  readonly pane: "screen" | "sidebar";
  readonly onToggle: (item: AndroidChatGroupItem) => void;
  readonly onShowMore: (item: AndroidChatOlderItem) => void;
}) {
  const { item, pane } = props;
  if (item.type === "android-chat-older") {
    return (
      <View className="ms-6">
        <ThreadListV2ShowMoreRow
          pane={pane}
          hiddenCount={item.hiddenCount}
          {...(item.state ? { state: item.state } : {})}
          onPress={() => props.onShowMore(item)}
        />
      </View>
    );
  }
  if (item.level === "settled") {
    return (
      <View className="ms-6">
        <ThreadListV2SettledShelfHeader
          pane={pane}
          count={item.count}
          disabled={item.disabled}
          expanded={item.expanded}
          onToggle={() => props.onToggle(item)}
        />
      </View>
    );
  }
  const isEnvironment = item.level === "environment";
  const iconTint =
    pane === "sidebar" ? "accent-drawer-foreground-muted" : "accent-foreground-muted";
  return (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={item.label}
      accessibilityState={{ expanded: item.expanded, disabled: item.disabled }}
      disabled={item.disabled}
      className={cn(
        "min-h-12 flex-row items-center gap-2 rounded-lg px-3",
        isEnvironment ? "mt-2" : "ms-3",
      )}
      onPress={() => props.onToggle(item)}
    >
      <SymbolView
        name={item.expanded ? "chevron.down" : "chevron.right"}
        size={12}
        tintColorClassName={iconTint}
      />
      <SymbolView
        name={isEnvironment ? "desktopcomputer" : "folder"}
        size={16}
        tintColorClassName={iconTint}
      />
      <Text
        numberOfLines={1}
        className={cn(
          "flex-1 text-sm",
          isEnvironment ? "font-t3-semibold" : "font-t3-medium",
          pane === "sidebar" ? "text-drawer-foreground" : "text-foreground",
        )}
      >
        {item.label}
      </Text>
    </RowPressable>
  );
}
