import { Text, View } from "react-native";
import { Card, Screen, Small } from "../components/ui";
import { SUPPORT_EMAIL } from "../lib/legal";
import { colors, space } from "../lib/theme";

// The App Store listing needs a support page. This is it, on the website and in the app.
const ANSWERS: { q: string; a: string }[] = [
  { q: "The app says it is waking up the server", a: "After a quiet spell the server needs up to a minute to start. Leave the app open and it carries on by itself." },
  { q: "I don't get reminders", a: "Turn on Profile > Workout reminders, and allow notifications for RepRise in the iPhone's Settings. Reminders come on the training days of your active plan." },
  { q: "How do I turn off the AI coach's access to my details?", a: "Go to Profile > AI coach and tap Withdraw permission. Plans are then made without AI." },
  { q: "How do I delete my account?", a: "Go to Profile and tap Delete account at the bottom. This removes your profile, plans and workouts for good." },
];

export default function Support() {
  return (
    <Screen>
      <Card>
        <Text style={{ fontSize: 18, fontWeight: "800", color: colors.text }}>Contact</Text>
        <Text selectable style={{ fontSize: 15, lineHeight: 22, color: colors.text }}>
          {SUPPORT_EMAIL ? `Write to ${SUPPORT_EMAIL} and say which iPhone you use and what happened.` : "RepRise is in testing. Send feedback through the TestFlight app."}
        </Text>
      </Card>
      {ANSWERS.map(({ q, a }) => (
        <View key={q} style={{ gap: space(1) }}>
          <Text accessibilityRole="header" style={{ fontSize: 16, fontWeight: "700", color: colors.text }}>
            {q}
          </Text>
          <Small>{a}</Small>
        </View>
      ))}
    </Screen>
  );
}
