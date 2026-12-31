import { useMemo, useState } from "react";
import { FlatList, Pressable, ScrollView, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Ionicons } from "@expo/vector-icons";
import { Button, Card, Chip, ChipGroup, ErrorView, Field, IconButton, Loading, tap } from "../components/ui";
import { MuscleDiagram } from "../components/MuscleDiagram";
import { api, ApiError, errorMessage } from "../lib/api";
import { MUSCLES, MUSCLE_LABEL } from "../lib/labels";
import { exercisePicker } from "../lib/pickers";
import type { Exercise, ExerciseType, MuscleGroup } from "../lib/types";
import { colors, space } from "../lib/theme";
import { Alert } from "../lib/alert";

export default function ExercisePicker() {
  const router = useRouter();
  const qc = useQueryClient();
  const exercises = useQuery({ queryKey: ["exercises"], queryFn: () => api.get<Exercise[]>("/exercises"), staleTime: 5 * 60_000 });
  const [search, setSearch] = useState("");
  const [muscle, setMuscle] = useState<MuscleGroup | null>(null);
  const [selected, setSelected] = useState<Exercise[]>([]);
  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (exercises.data ?? []).filter((e) => (!muscle || e.primaryMuscle === muscle) && (!q || e.name.toLowerCase().includes(q)));
  }, [exercises.data, search, muscle]);

  const toggle = (e: Exercise) => {
    tap();
    setSelected((s) => (s.some((x) => x.id === e.id) ? s.filter((x) => x.id !== e.id) : [...s, e]));
  };

  const done = () => {
    exercisePicker.resolve(selected);
    router.back();
  };

  if (exercises.isPending) return <Loading />;
  if (exercises.isError) return <ErrorView message={errorMessage(exercises.error)} onRetry={() => exercises.refetch()} />;

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={{ padding: space(4), paddingBottom: space(2), gap: space(3) }}>
        <Field placeholder="Search exercises" value={search} onChangeText={setSearch} autoCorrect={false} clearButtonMode="while-editing" />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space(2) }}>
          <Chip label="All" selected={!muscle} onPress={() => setMuscle(null)} />
          {MUSCLES.map((m) => (
            <Chip key={m.value} label={m.label} selected={muscle === m.value} onPress={() => setMuscle(muscle === m.value ? null : m.value)} />
          ))}
        </ScrollView>
      </View>
      <FlatList
        data={filtered}
        keyExtractor={(e) => e.id}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: space(4), paddingBottom: space(4), gap: space(2) }}
        ListEmptyComponent={<Text style={{ color: colors.muted, textAlign: "center", marginTop: space(6) }}>No exercises match.</Text>}
        ListFooterComponent={
          creating ? (
            <CustomExerciseForm
              initialName={search}
              onCreated={(ex) => {
                setCreating(false);
                setSelected((s) => [...s, ex]);
                void qc.invalidateQueries({ queryKey: ["exercises"] });
              }}
              onCancel={() => setCreating(false)}
            />
          ) : (
            <Button title="Create a custom exercise" icon="add" variant="ghost" size="md" style={{ marginTop: space(2) }} onPress={() => setCreating(true)} />
          )
        }
        renderItem={({ item }) => {
          const on = selected.some((s) => s.id === item.id);
          if (editingId === item.id) {
            return (
              <CustomExerciseForm
                existing={item}
                initialName={item.name}
                onCreated={(ex) => {
                  setEditingId(null);
                  setSelected((s) => s.map((x) => (x.id === ex.id ? ex : x)));
                  // Plans, history and charts all show the exercise's name.
                  void qc.invalidateQueries();
                }}
                onDeleted={() => {
                  setEditingId(null);
                  setSelected((s) => s.filter((x) => x.id !== item.id));
                  void qc.invalidateQueries();
                }}
                onCancel={() => setEditingId(null)}
              />
            );
          }
          return (
            <Pressable onPress={() => toggle(item)} style={{ flexDirection: "row", alignItems: "center", gap: space(3), backgroundColor: colors.card, padding: space(3), borderRadius: 14, borderWidth: 2, borderColor: on ? colors.primary : "transparent" }}>
              <MuscleDiagram primary={item.primaryMuscle} secondary={item.secondaryMuscles} size={42} />
              <View style={{ flex: 1 }}>
                <Text style={{ fontSize: 16, fontWeight: "600", color: colors.text }}>{item.name}</Text>
                <Text style={{ color: colors.muted, fontSize: 13 }}>
                  {MUSCLE_LABEL[item.primaryMuscle]} · {item.equipment}
                  {item.ownerId ? " · custom" : ""}
                </Text>
              </View>
              {item.ownerId ? <IconButton label={`Edit ${item.name}`} icon="create-outline" size={20} color={colors.muted} onPress={() => setEditingId(item.id)} /> : null}
              <Ionicons name={on ? "checkmark-circle" : "add-circle-outline"} size={26} color={on ? colors.primary : colors.faint} />
            </Pressable>
          );
        }}
      />
      <View style={{ padding: space(4), paddingBottom: space(8), borderTopWidth: 1, borderTopColor: colors.border, backgroundColor: colors.bg }}>
        <Button title={selected.length ? `Add ${selected.length} exercise${selected.length > 1 ? "s" : ""}` : "Select exercises"} disabled={!selected.length} onPress={done} />
      </View>
    </View>
  );
}

/** Create a custom exercise, or (given `existing`) rename, change or delete one. */
function CustomExerciseForm({
  initialName,
  existing,
  onCreated,
  onDeleted,
  onCancel,
}: {
  initialName: string;
  existing?: Exercise;
  onCreated: (e: Exercise) => void;
  onDeleted?: () => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [muscle, setMuscle] = useState<MuscleGroup>(existing?.primaryMuscle ?? "chest");
  const [type, setType] = useState<ExerciseType>(existing?.type ?? "STRENGTH");
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const save = async () => {
    if (!name.trim()) return Alert.alert("Name your exercise");
    setSaving(true);
    try {
      const body = { name: name.trim(), primaryMuscle: muscle, type };
      const defaultEquipment = type === "CARDIO" ? "none" : "bodyweight";
      onCreated(
        existing
          ? await api.put<Exercise>(`/exercises/${existing.id}`, { ...body, equipment: type === existing.type ? existing.equipment : defaultEquipment })
          : await api.post<Exercise>("/exercises", { ...body, equipment: defaultEquipment }),
      );
    } catch (e) {
      setSaving(false);
      Alert.alert(existing ? "Couldn't save exercise" : "Couldn't create exercise", errorMessage(e));
    }
  };
  const remove = async (force: boolean) => {
    if (!existing) return;
    setDeleting(true);
    try {
      await api.del(`/exercises/${existing.id}${force ? "?force=1" : ""}`);
      onDeleted?.();
    } catch (e) {
      setDeleting(false);
      // In use: the server says where, and we ask once more before removing it from there too.
      if (!force && e instanceof ApiError && e.status === 409) {
        return Alert.alert("Delete it everywhere?", `${e.message} This can't be undone.`, [
          { text: "Cancel", style: "cancel" },
          { text: "Delete everywhere", style: "destructive", onPress: () => void remove(true) },
        ]);
      }
      Alert.alert("Couldn't delete exercise", errorMessage(e));
    }
  };
  const confirmDelete = () =>
    Alert.alert(`Delete ${existing?.name}?`, undefined, [
      { text: "Cancel", style: "cancel" },
      { text: "Delete", style: "destructive", onPress: () => void remove(false) },
    ]);
  return (
    <Card style={{ marginTop: existing ? 0 : space(2), gap: space(3) }}>
      <Text style={{ fontWeight: "800", fontSize: 16, color: colors.text }}>{existing ? "Edit exercise" : "New custom exercise"}</Text>
      <Field placeholder="Exercise name" value={name} onChangeText={setName} autoFocus maxLength={60} />
      <ChipGroup>
        {(["STRENGTH", "CARDIO", "MOBILITY"] as const).map((t) => (
          <Chip key={t} label={t.charAt(0) + t.slice(1).toLowerCase()} selected={type === t} onPress={() => setType(t)} />
        ))}
      </ChipGroup>
      <ChipGroup>
        {MUSCLES.map((m) => (
          <Chip key={m.value} label={m.label} selected={muscle === m.value} onPress={() => setMuscle(m.value)} />
        ))}
      </ChipGroup>
      <View style={{ flexDirection: "row", gap: space(2) }}>
        <Button title="Cancel" variant="ghost" size="md" style={{ flex: 1 }} onPress={onCancel} />
        <Button title={existing ? "Save" : "Create"} size="md" style={{ flex: 1 }} onPress={save} loading={saving} />
      </View>
      {existing && <Button title="Delete exercise" icon="trash-outline" variant="ghost" size="md" onPress={confirmDelete} loading={deleting} />}
    </Card>
  );
}
