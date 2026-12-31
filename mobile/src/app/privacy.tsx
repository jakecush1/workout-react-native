import { Text, View } from "react-native";
import { Screen, Small } from "../components/ui";
import { PRIVACY_UPDATED, SUPPORT_EMAIL } from "../lib/legal";
import { colors, space } from "../lib/theme";

// Shown in the app and, at the same address, on the website. The App Store listing links to that one.
// Keep it true: when the app starts to collect or share something new, add it here first.
const SECTIONS: { title: string; body: string[] }[] = [
  {
    title: "What RepRise stores",
    body: [
      "Your account: first name, email address and password. The password is stored only in scrambled (hashed) form.",
      "Your profile, if you fill it in: birth year, sex, height, weight, training goal, experience, equipment and training days.",
      "Your training: plans, custom exercises, logged workouts, calendar bookings, notes and body weight entries.",
      "This is used to run the app: to make plans, show your progress and answer your questions. There are no ads and no tracking, and your data is not sold.",
    ],
  },
  {
    title: "The AI coach",
    body: [
      "If you allow it, the app sends details to an outside AI company when you chat with the coach or ask it to build a plan: what you type, your first name, age, sex, height, weight, goal, experience, equipment, active plan and recent workouts. Your email address and password are never sent.",
      "The built-in coach uses Groq, Google Gemini, OpenRouter or Anthropic. Each handles what it receives under its own privacy policy. On Google's free service, Google may use it to improve its products.",
      "If you link your own AI account, your requests go to that company instead. Your key stays on your device and passes through our server without being saved.",
      "Coach chats are not saved on our server. You can withdraw your permission at any time in Profile > AI coach. The rest of the app works without it.",
    ],
  },
  {
    title: "Where it is kept",
    body: [
      "The database is hosted by Neon in the United States, and the server by Render. They handle the data only to run the app. Connections are encrypted.",
      "Reminders are scheduled on your phone. Your sign-in and any linked AI key are kept in the iPhone Keychain, or in the browser's storage on the web version.",
    ],
  },
  {
    title: "Your choices",
    body: [
      "You can see and change your profile in the app. Profile > Delete account removes your account and everything stored with it from our database straight away. Backups and server logs expire on their own afterwards.",
      "RepRise is not meant for children under 13.",
    ],
  },
];

export default function Privacy() {
  return (
    <Screen>
      <Small>Last updated {PRIVACY_UPDATED}</Small>
      {SECTIONS.map((s) => (
        <View key={s.title} style={{ gap: space(2) }}>
          <Heading>{s.title}</Heading>
          {s.body.map((p) => (
            <Paragraph key={p}>{p}</Paragraph>
          ))}
        </View>
      ))}
      <View style={{ gap: space(2) }}>
        <Heading>Questions</Heading>
        <Paragraph>
          {SUPPORT_EMAIL ? `Write to ${SUPPORT_EMAIL} about your data or this policy.` : "RepRise is in testing. A contact address will be added here before it is released."}
        </Paragraph>
      </View>
    </Screen>
  );
}

function Heading({ children }: { children: string }) {
  return (
    <Text accessibilityRole="header" style={{ fontSize: 18, fontWeight: "800", color: colors.text }}>
      {children}
    </Text>
  );
}

function Paragraph({ children }: { children: string }) {
  return (
    <Text selectable style={{ fontSize: 15, lineHeight: 22, color: colors.text }}>
      {children}
    </Text>
  );
}
