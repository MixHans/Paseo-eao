import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, SettingsRow } from "@getpaseo/plugin/client/ui";
import { Platform, Pressable, StyleSheet, View } from "react-native";

type SelectionRowProps = {
  label: string;
  hint?: string;
  checked: boolean | "mixed";
  onChange: (checked: boolean) => void;
  theme: PluginScreenProps["theme"];
  disabled?: boolean;
  testID?: string;
};

// Match the host checkbox glyph and Space behavior
// while letting the host render the row's text, spacing, and hint.
export function SelectionRow({ label, hint, checked, onChange, theme, disabled = false, testID }: SelectionRowProps) {
  const { colors } = theme;
  const marked = checked !== false;
  const toggle = () => onChange(checked !== true);
  const webKeys = Platform.OS === "web" && !disabled ? {
    onKeyDown(event: { key: string; repeat?: boolean; preventDefault(): void }) {
      if (event.key === " " || event.key === "Spacebar") {
        event.preventDefault();
        if (!event.repeat) toggle();
      }
    },
  } : {};

  return (
    <Pressable
      testID={testID}
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled }}
      aria-checked={checked}
      disabled={disabled}
      onPress={toggle}
      {...webKeys}
      style={({ pressed, hovered }: { pressed: boolean; hovered?: boolean }) => [
        styles.row,
        disabled && styles.disabled,
        !disabled && (hovered || pressed) && { backgroundColor: colors.surface2 },
      ]}
    >
      <View style={[styles.box, {
        backgroundColor: marked ? colors.accent : "transparent",
        borderColor: marked ? colors.accent : colors.border,
      }]}>
        {marked && <Icon name={checked === "mixed" ? "Minus" : "Check"} size={14} color={colors.accentForeground} />}
      </View>
      <View style={styles.content}>
        <SettingsRow label={label} hint={hint} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", paddingLeft: 16 },
  box: { width: 18, height: 18, flexShrink: 0, borderRadius: 2, borderWidth: 1,
    alignItems: "center", justifyContent: "center" },
  content: { flex: 1, minWidth: 0 },
  disabled: { opacity: 0.5 },
});
