// Pop-up dialogs that work everywhere the app runs.
//
// React Native's own Alert shows the system dialog on a phone, but in a browser it does nothing:
// the call returns and no dialog appears, so a question like "Delete this plan?" can never be
// answered. Screens import Alert from here instead. On a phone it is the system dialog, unchanged.
// In the web version the same call queues a dialog that <AlertHost /> (mounted once, in the root
// layout) shows.

import { Alert as SystemAlert, Platform } from "react-native";
import { createStore } from "./store";

export interface AlertButton {
  text?: string;
  onPress?: () => void;
  style?: "default" | "cancel" | "destructive";
}

export interface QueuedAlert {
  id: number;
  title: string;
  message?: string;
  buttons: AlertButton[];
}

/** Dialogs waiting to be shown in the web version, oldest first. Always empty on a phone. */
export const alertQueue = createStore<QueuedAlert[]>([]);

let nextId = 1;

export const Alert = {
  /** The same call as React Native's Alert.alert. Without buttons the dialog gets a single "OK". */
  alert(title: string, message?: string, buttons?: AlertButton[]) {
    if (Platform.OS !== "web") {
      SystemAlert.alert(title, message, buttons);
      return;
    }
    alertQueue.set((waiting) => [...waiting, { id: nextId++, title, message, buttons: buttons?.length ? buttons : [{ text: "OK" }] }]);
  },
};

/** Close a queued dialog, then run what its button does (which may well open the next dialog). */
export function answerAlert(alert: QueuedAlert, button?: AlertButton) {
  alertQueue.set((waiting) => waiting.filter((other) => other.id !== alert.id));
  button?.onPress?.();
}
