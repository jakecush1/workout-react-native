import { Modal, Platform, StyleSheet, Text, View } from "react-native";
import { Button } from "./ui";
import { alertQueue, answerAlert, type AlertButton } from "../lib/alert";
import { colors, radius, space } from "../lib/theme";

const VARIANT = { default: "primary", cancel: "ghost", destructive: "danger" } as const;

/**
 * Shows the dialogs that Alert.alert queues in the web version, one at a time. Mounted once, in the
 * root layout. On a phone the system dialog does the job and this renders nothing.
 */
export function AlertHost() {
  const waiting = alertQueue.use();
  const alert = waiting[0];
  if (Platform.OS !== "web" || !alert) return null;

  const cancel = alert.buttons.find((b) => b.style === "cancel");
  // What Escape means: "cancel" when the dialog offers it, otherwise its only button. A dialog
  // with several answers and no cancel has to be answered.
  const onEscape = cancel ?? (alert.buttons.length === 1 ? alert.buttons[0] : undefined);
  // Like the system dialog: two buttons sit side by side, more are stacked with cancel last.
  const stacked = alert.buttons.length > 2;
  const buttons: AlertButton[] = stacked ? [...alert.buttons.filter((b) => b !== cancel), ...(cancel ? [cancel] : [])] : alert.buttons;

  return (
    <Modal transparent visible animationType="fade" onRequestClose={() => onEscape && answerAlert(alert, onEscape)}>
      <View style={styles.backdrop}>
        <View key={alert.id} style={styles.card}>
          <Text role="heading" style={styles.title}>
            {alert.title}
          </Text>
          {alert.message ? <Text style={styles.message}>{alert.message}</Text> : null}
          <View style={[styles.buttons, { flexDirection: stacked ? "column" : "row" }]}>
            {buttons.map((button, i) => (
              <Button
                key={i}
                title={button.text ?? "OK"}
                size="md"
                variant={VARIANT[button.style ?? "default"]}
                style={stacked ? undefined : { flex: 1 }}
                onPress={() => answerAlert(alert, button)}
              />
            ))}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: "center", justifyContent: "center", padding: space(6), backgroundColor: "rgba(20, 22, 26, 0.5)" },
  card: { width: "100%", maxWidth: 380, gap: space(2), padding: space(5), borderRadius: radius.lg, backgroundColor: colors.card },
  title: { fontSize: 18, fontWeight: "800", color: colors.text },
  message: { fontSize: 15, lineHeight: 21, color: colors.muted },
  buttons: { gap: space(2.5), marginTop: space(3) },
});
