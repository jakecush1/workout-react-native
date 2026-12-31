// Permission to send someone's details to an outside AI company. Apple requires asking before the
// first time (App Review guideline 5.1.2), and it is asked once per account on each phone.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Alert } from "./alert";
import { createStore } from "./store";
import type { CoachStatus } from "./types";

const KEY = "ai-consent";
// Every company the server's built-in coach can be set up with (server/src/lib/aiProviders.ts).
const BUILT_IN = ["Groq", "Google Gemini", "OpenRouter", "Anthropic (Claude)"];

const store = createStore<{ loaded: boolean; given: boolean }>({ loaded: false, given: false });

async function load() {
  if (!store.get().loaded) {
    const given = (await AsyncStorage.getItem(KEY).catch(() => null)) === "yes";
    // Someone may have answered while this was reading.
    if (!store.get().loaded) store.set({ loaded: true, given });
  }
  return store.get().given;
}

async function save(given: boolean) {
  store.set({ loaded: true, given });
  await (given ? AsyncStorage.setItem(KEY, "yes") : AsyncStorage.removeItem(KEY)).catch(() => {});
}

/** True when it is fine to send this request to an AI. Asks the first time, and again after a no. */
export async function ensureAiConsent(coach: CoachStatus | undefined): Promise<boolean> {
  if (await load()) return true;
  // "Groq (openai/gpt-oss-120b)": the company is enough here.
  const now = coach?.provider?.replace(/ \(.*\)$/, "") ?? "an AI service";
  // A linked account answers alone; the built-in coach moves on to the next company when one is busy.
  const others = BUILT_IN.filter((name) => !name.includes(now)).join(", ");
  const who = coach?.source === "user" ? now : `outside AI companies: ${now} now, and ${others} when it is busy`;
  return new Promise((resolve) => {
    Alert.alert(
      "Share your details with an AI service?",
      `The coach runs on ${who}. To answer you, the app sends what you type, your name, age, sex, height, weight, goal, plan and recent workouts.\n\nAI can be wrong and is not medical advice. You can withdraw this in Profile > AI coach.`,
      [
        { text: "Don't share", style: "cancel", onPress: () => resolve(false) },
        { text: "Allow", onPress: () => void save(true).then(() => resolve(true)) },
      ],
    );
  });
}

/** Take the permission back, or forget it when the account leaves this phone. */
export const clearAiConsent = () => save(false);

export function useAiConsent() {
  const { given } = store.use();
  return given;
}

/** Reads the saved answer so screens can show it. */
export const loadAiConsent = load;
