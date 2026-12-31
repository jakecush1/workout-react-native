import { useEffect, useRef, useState } from "react";
import { Platform, Text, View } from "react-native";
import * as Linking from "expo-linking";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Ionicons } from "@expo/vector-icons";
import { Badge, Button, Card, ErrorView, Field, Loading, OptionCard, Row, Screen, SectionTitle, Small } from "../components/ui";
import { api, errorMessage } from "../lib/api";
import { PROVIDER_COPY, aiHeadersFor, isAiProviderId, linkProvider, looksLikeApiKey, selectProvider, unlinkProvider, useAiSettings, type AiProviderId } from "../lib/aiSettings";
import { clearAiConsent, useAiConsent } from "../lib/aiConsent";
import type { CoachStatus } from "../lib/types";
import { colors, space } from "../lib/theme";
import { Alert } from "../lib/alert";

// Where a linked key is kept: the Keychain on a phone, the browser's own storage in the web version.
const DEVICE = Platform.OS === "web" ? "this browser" : "this phone";
const HERE = Platform.OS === "web" ? "in this browser" : "on this phone";

export default function AiSettings() {
  const ai = useAiSettings();
  const sharing = useAiConsent();
  const qc = useQueryClient();
  // No AI headers on purpose: this asks what the built-in coach is and which providers can be linked.
  const status = useQuery({ queryKey: ["coachStatus", "app"], queryFn: () => api.get<CoachStatus>("/coach/status") });
  // The unlinked provider whose "paste your key" form is showing.
  const [open, setOpen] = useState<AiProviderId | null>(null);

  if (!ai.loaded || status.isPending) return <Loading />;
  if (status.isError) return <ErrorView message={errorMessage(status.error)} onRetry={() => status.refetch()} />;

  // Without AI headers the top-level fields describe the built-in coach, and they are all an older server sends.
  const app = status.data.app ?? status.data;
  // Server order, limited to the providers this version of the app knows about.
  const providers = status.data.linkable?.map((p) => p.id).filter(isAiProviderId);
  // Linked here, but not offered by this server (an older server, or one that dropped the provider).
  // They still get a row, so the key can always be removed.
  const stranded = ai.linked.filter((id) => !providers?.includes(id));

  const refresh = () => void qc.invalidateQueries({ queryKey: ["coachStatus"] });

  // Switching and unlinking only touch this phone, but the Keychain can still refuse.
  const change = async (action: () => Promise<void>) => {
    try {
      await action();
      refresh();
    } catch (e) {
      Alert.alert("Couldn't update your AI settings", errorMessage(e));
    }
  };

  const unlink = (id: AiProviderId) =>
    Alert.alert(`Unlink ${PROVIDER_COPY[id].title}?`, `Your API key will be removed from ${DEVICE}.`, [
      { text: "Cancel", style: "cancel" },
      { text: "Unlink", style: "destructive", onPress: () => void change(() => unlinkProvider(id)) },
    ]);

  return (
    <Screen>
      <OptionCard
        title="Free coach"
        blurb={app.available ? `Powered by ${app.provider ?? "AI"}. Nothing to set up.` : "Not switched on for this server yet."}
        selected={ai.provider === null}
        onPress={() => void change(() => selectProvider(null))}
      />

      {providers ? (
        <>
          <SectionTitle>Use your own AI account</SectionTitle>
          <Small>{"A ChatGPT or Claude subscription can't be connected directly. Those providers only let apps connect with an API key."}</Small>
          {providers.map((id) => {
            const copy = PROVIDER_COPY[id];
            const linked = ai.linked.includes(id);
            const active = ai.provider === id;
            const expanded = open === id && !linked;
            return (
              <View key={id} style={{ gap: space(2) }}>
                <OptionCard
                  title={copy.title}
                  blurb={copy.blurb}
                  selected={active}
                  onPress={() => {
                    if (linked) void change(() => selectProvider(id));
                    else setOpen(expanded ? null : id);
                  }}
                  right={
                    linked ? (
                      <Row gap={1.5}>
                        {/* A Badge aligns itself to the top; the wrapper lets the row center it. */}
                        <View>
                          <Badge tone="success" label="Linked" />
                        </View>
                        {active ? <Ionicons name="checkmark-circle" size={24} color={colors.primary} /> : null}
                      </Row>
                    ) : (
                      <Ionicons name={expanded ? "chevron-up" : "chevron-down"} size={18} color={colors.faint} />
                    )
                  }
                />
                {expanded && (
                  <LinkForm
                    id={id}
                    onLinked={() => {
                      setOpen(null);
                      refresh();
                    }}
                  />
                )}
                {linked && <Button title="Unlink" icon="unlink-outline" variant="ghost" size="sm" style={{ alignSelf: "flex-end" }} onPress={() => unlink(id)} />}
              </View>
            );
          })}
          <Small style={{ textAlign: "center" }}>Your key is stored only {HERE} and is sent to our server just to reach the provider. The server never saves it.</Small>
        </>
      ) : (
        <Card style={{ backgroundColor: colors.infoSoft }}>
          <Row style={{ alignItems: "flex-start" }}>
            <Ionicons name="information-circle" size={20} color={colors.info} />
            <Small style={{ flex: 1, color: colors.text }}>Linking your own AI account needs the latest server version.</Small>
          </Row>
        </Card>
      )}

      <SectionTitle>Sharing with AI</SectionTitle>
      <Small>
        {sharing
          ? "You allowed the coach to send your profile, plan, recent workouts and messages to the AI service that answers."
          : "Nothing is sent to an AI service until you allow it. You are asked the first time you use the coach."}
      </Small>
      {sharing && <Button title="Withdraw permission" icon="hand-left-outline" variant="ghost" size="sm" style={{ alignSelf: "flex-start" }} onPress={() => void clearAiConsent()} />}

      {stranded.map((id) => (
        <View key={id} style={{ gap: space(2) }}>
          <OptionCard
            title={PROVIDER_COPY[id].title}
            blurb={`This server can't use it right now. Your key is still saved ${HERE}.`}
            selected={ai.provider === id}
            onPress={() => {}}
            right={
              <View>
                <Badge tone="warning" label="Unavailable" />
              </View>
            }
          />
          <Button title="Unlink" icon="unlink-outline" variant="ghost" size="sm" style={{ alignSelf: "flex-end" }} onPress={() => unlink(id)} />
        </View>
      ))}
    </Screen>
  );
}

/** Checks a pasted key with the provider (through our server) and saves it on this phone only if it works. */
function LinkForm({ id, onLinked }: { id: AiProviderId; onLinked: () => void }) {
  const copy = PROVIDER_COPY[id];
  const [apiKey, setApiKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // False once the form is closed, the screen is left or the user is signed out.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const submit = async () => {
    const key = apiKey.trim();
    if (!key || busy) return;
    if (!looksLikeApiKey(key)) return setError("That doesn't look like an API key. Paste it again without spaces.");
    setBusy(true);
    setError(null);
    try {
      // One real request with this key, so a typo shows up now and not in the middle of a chat.
      await api.post("/coach/verify", undefined, { headers: aiHeadersFor(id, key), timeoutMs: 60_000 });
      // Closed while we were checking: don't save a key behind the user's back.
      if (!alive.current) return;
      await linkProvider(id, key);
      onLinked();
    } catch (e) {
      if (alive.current) setError(errorMessage(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const openKeyPage = () =>
    void Linking.openURL(copy.keyUrl).catch(() => Alert.alert("Couldn't open your browser", `Go to ${copy.keyUrl} to create a key.`));

  return (
    <Card>
      <Field
        label="API key"
        value={apiKey}
        onChangeText={(text) => {
          setApiKey(text);
          setError(null);
        }}
        placeholder={copy.placeholder}
        secureTextEntry
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        editable={!busy}
        returnKeyType="go"
        onSubmitEditing={submit}
      />
      {error ? <Text style={{ color: colors.danger, fontWeight: "600" }}>{error}</Text> : null}
      <Row gap={3}>
        <Button title="Get a key" icon="open-outline" variant="ghost" size="md" style={{ flex: 1 }} onPress={openKeyPage} />
        <Button title="Link account" size="md" style={{ flex: 1 }} loading={busy} disabled={!apiKey.trim()} onPress={submit} />
      </Row>
    </Card>
  );
}
