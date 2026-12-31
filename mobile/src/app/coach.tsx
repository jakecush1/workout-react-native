import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { Stack, useRouter } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, Chip, ChipGroup, Empty, ErrorView, IconButton, Loading, Small, tap } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { ensureAiConsent } from "../lib/aiConsent";
import { aiHeaders } from "../lib/aiSettings";
import { useUser } from "../lib/auth";
import { useCoachStatus } from "../lib/useCoachStatus";
import { colors, radius, space } from "../lib/theme";

interface Msg {
  role: "user" | "assistant";
  content: string;
  failed?: boolean;
}

// The server shows the model only the most recent turns, and refuses a single message longer
// than this, so there is no point in sending more. Older servers refuse longer conversations outright.
const HISTORY_TURNS = 20;
const MAX_MESSAGE_CHARS = 4000;

/** What goes to the server: the end of the conversation, starting at something the person said. */
function recentHistory(messages: Msg[]) {
  let recent = messages.slice(-HISTORY_TURNS);
  while (recent[0]?.role === "assistant") recent = recent.slice(1);
  return recent.map(({ role, content }) => ({ role, content: content.slice(0, MAX_MESSAGE_CHARS) }));
}

const SUGGESTIONS = [
  "How do I know what weight to start with?",
  "I'm sore from last workout. Should I still train?",
  "I only have 20 minutes today. What should I do?",
  "How do I grow my biceps faster?",
];

export default function Coach() {
  const user = useUser();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  // Follows the AI coach settings: the free built-in coach, or the account this person linked.
  const status = useCoachStatus();
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);

  useEffect(() => {
    const t = setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 80);
    return () => clearTimeout(t);
  }, [messages.length, sending]);

  const openSettings = useCallback(() => router.push("/ai-settings"), [router]);
  // Set from inside the screen so every state below (loading, error, unavailable, chat) gets the settings button.
  // Memoised: new options on every render would set the header again on each keystroke in the message box.
  const header = useMemo(
    () => (
      <Stack.Screen
        options={{ headerRight: () => <IconButton label="AI coach settings" icon="settings-outline" color={colors.primary} onPress={openSettings} /> }}
      />
    ),
    [openSettings],
  );

  if (status.isPending) {
    return (
      <>
        {header}
        <Loading />
      </>
    );
  }
  if (status.isError) {
    return (
      <>
        {header}
        <ErrorView message={errorMessage(status.error)} onRetry={() => status.refetch()} />
      </>
    );
  }
  if (!status.data.available) {
    return (
      <View style={{ flex: 1, backgroundColor: colors.bg, padding: space(4) }}>
        {header}
        <Empty
          icon="chatbubbles-outline"
          title="AI coach isn't available yet"
          body="The free coach isn't switched on for this server yet. You can link your own AI account instead."
          action={<Button title="AI coach settings" icon="settings-outline" onPress={openSettings} />}
        />
      </View>
    );
  }

  const send = async (text: string) => {
    const content = text.trim();
    if (!content || sending) return;
    tap();
    if (!(await ensureAiConsent(status.data))) return;
    setInput("");
    const history = [...messages.filter((m) => !m.failed), { role: "user" as const, content }];
    setMessages([...messages.filter((m) => !m.failed), { role: "user", content }]);
    setSending(true);
    try {
      const res = await api.post<{ reply: string }>(
        "/coach/chat",
        { messages: recentHistory(history) },
        { timeoutMs: 120_000, headers: aiHeaders() },
      );
      setMessages((m) => [...m, { role: "assistant", content: res.reply }]);
    } catch (e) {
      setMessages((m) => [...m, { role: "assistant", content: errorMessage(e), failed: true }]);
    } finally {
      setSending(false);
    }
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.bg }}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      keyboardVerticalOffset={insets.top + 48}
    >
      {header}
      <ScrollView
        ref={scrollRef}
        contentContainerStyle={{ padding: space(4), gap: space(2.5), flexGrow: 1 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="interactive"
      >
        {messages.length === 0 && (
          <View style={{ gap: space(3), paddingTop: space(4) }}>
            <View style={{ alignItems: "center", gap: space(2) }}>
              <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: colors.primarySoft, alignItems: "center", justifyContent: "center" }}>
                <Ionicons name="chatbubbles" size={30} color={colors.primary} />
              </View>
              <Text style={{ fontSize: 22, fontWeight: "800", color: colors.text }}>Hey {user.name}! 👋</Text>
              <Small style={{ textAlign: "center" }}>
                Ask me anything about training, your plan, form or recovery. I know your goal and your schedule.
              </Small>
              {status.data.provider ? <Small style={{ textAlign: "center", color: colors.faint }}>Powered by {status.data.provider}</Small> : null}
            </View>
            <ChipGroup>
              {SUGGESTIONS.map((s) => (
                <Chip key={s} label={s} onPress={() => void send(s)} />
              ))}
            </ChipGroup>
          </View>
        )}
        {messages.map((m, i) => (
          <View
            key={i}
            style={{
              maxWidth: "85%",
              alignSelf: m.role === "user" ? "flex-end" : "flex-start",
              backgroundColor: m.role === "user" ? colors.primary : m.failed ? colors.dangerSoft : colors.card,
              borderRadius: radius.lg,
              borderBottomRightRadius: m.role === "user" ? 4 : radius.lg,
              borderBottomLeftRadius: m.role === "user" ? radius.lg : 4,
              paddingHorizontal: space(3.5),
              paddingVertical: space(2.5),
            }}
          >
            <Text style={{ fontSize: 15, lineHeight: 21, color: m.role === "user" ? "#fff" : m.failed ? colors.danger : colors.text }}>
              {m.content}
            </Text>
          </View>
        ))}
        {sending && (
          <View style={{ alignSelf: "flex-start", backgroundColor: colors.card, borderRadius: radius.lg, padding: space(3) }}>
            <ActivityIndicator size="small" color={colors.primary} />
          </View>
        )}
        {messages.length > 0 && (
          <Small style={{ textAlign: "center", marginTop: space(2) }}>AI can be wrong and is not medical advice. Check with a doctor about pain, injuries or health conditions.</Small>
        )}
      </ScrollView>
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-end",
          gap: space(2),
          padding: space(3),
          paddingBottom: Math.max(insets.bottom, space(3)),
          borderTopWidth: 1,
          borderTopColor: colors.border,
          backgroundColor: colors.bg,
        }}
      >
        <TextInput
          value={input}
          onChangeText={setInput}
          placeholder="Ask your coach…"
          placeholderTextColor={colors.faint}
          multiline
          maxLength={2000}
          style={{
            flex: 1,
            minWidth: 0,
            maxHeight: 110,
            backgroundColor: colors.card,
            borderRadius: radius.lg,
            borderWidth: 1,
            borderColor: colors.border,
            paddingHorizontal: space(3.5),
            paddingVertical: space(2.5),
            fontSize: 16,
            color: colors.text,
          }}
        />
        <Pressable
          accessibilityLabel="Send"
          disabled={!input.trim() || sending}
          onPress={() => void send(input)}
          style={{
            width: 44,
            height: 44,
            borderRadius: 22,
            backgroundColor: input.trim() && !sending ? colors.primary : colors.border,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Ionicons name="arrow-up" size={22} color="#fff" />
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}
