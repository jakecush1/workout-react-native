import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { uid } from "../lib/auth.js";
import { HttpError } from "../lib/http.js";
import { allow, builtInAllowance } from "../lib/rateLimit.js";
import {
  COACH_HISTORY,
  LINKABLE,
  coachChat,
  labelOf,
  parseUserCredential,
  providersForRequest,
  resolveAppProviders,
  toAiError,
  verifyProvider,
} from "../lib/ai.js";

export const coachRouter = Router();

const TEN_MINUTES = 10 * 60_000;

/** A failed AI call as the response the app expects: clean message, stable code, never 401/403. */
function aiFailure(e: unknown): HttpError {
  const error = toAiError(e);
  return new HttpError(error.status, error.message, error.code);
}

/** Who would answer this request. Only reads configuration; the provider itself is not called. */
coachRouter.get("/status", async (req, res) => {
  const user = parseUserCredential(req);
  const app = (await resolveAppProviders())[0] ?? null;
  const active = user?.provider ?? app;
  res.json({
    available: !!active,
    provider: active ? labelOf(active) : null,
    source: active?.source ?? null,
    // The built-in default, whatever the headers say, so the app can offer it as the free option.
    app: { available: !!app, provider: app ? labelOf(app) : null },
    linkable: LINKABLE,
  });
});

/** Check that the account in the request headers really works, before the app saves the key. */
coachRouter.post("/verify", async (req, res) => {
  // Each check is a real call to the provider with a key we can't vouch for, so keep guessing slow.
  if (!allow(`verify:${uid(req)}`, 10, TEN_MINUTES)) {
    throw new HttpError(429, "Too many attempts. Try again in a few minutes.", "too_many_requests");
  }
  const user = parseUserCredential(req);
  if (!user) throw new HttpError(400, "No AI account to check.", "ai_bad_key");
  await verifyProvider(user.provider).catch((e: unknown) => {
    throw aiFailure(e);
  });
  res.json({ ok: true, provider: labelOf(user.provider) });
});

const chatInput = z.object({
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), content: z.string() })).min(1),
});

const MAX_MESSAGE_CHARS = 4000;

/**
 * The part of the conversation the model is shown. The app sends the conversation along with every
 * question, so whatever is old or oversized is cut to fit: refusing it would break the chat until
 * the person leaves the screen. Only the new question is held to the limits.
 */
function readConversation(body: unknown) {
  const { messages } = chatInput.parse(body);
  const question = messages[messages.length - 1];
  const asked = question.content.trim();
  if (question.role !== "user" || !asked) throw new HttpError(400, "Type a question for the coach first.");
  if (asked.length > MAX_MESSAGE_CHARS) throw new HttpError(400, `That message is too long. Keep it under ${MAX_MESSAGE_CHARS} characters.`);
  return messages
    .slice(-COACH_HISTORY)
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, MAX_MESSAGE_CHARS) }))
    .filter((m) => m.content);
}

const DAILY_LIMIT_REACHED = {
  person: "You've reached today's limit for the free AI coach. Try again tomorrow, or link your own AI account in Profile > AI coach.",
  everyone: "The free AI coach has reached its limit for today. Try again tomorrow, or link your own AI account in Profile > AI coach.",
};

coachRouter.post("/chat", async (req, res) => {
  const userId = uid(req);
  // Checked before anything is counted, so a request that could never work doesn't use up the limits.
  const messages = readConversation(req.body);
  const providers = await providersForRequest(req);
  if (providers.length === 0) {
    throw new HttpError(503, "The AI coach isn't set up yet. You can link your own AI account in Profile > AI coach.", "ai_not_configured");
  }
  if (!allow(`chat:${userId}`, 30, TEN_MINUTES)) {
    throw new HttpError(429, "You're sending messages very fast. Give it a minute.", "too_many_requests");
  }
  if (providers[0].source === "app") {
    const spent = builtInAllowance(userId);
    if (spent) throw new HttpError(429, DAILY_LIMIT_REACHED[spent], "too_many_requests");
  }

  const [user, activePlan, recent] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: userId } }),
    prisma.plan.findFirst({
      where: { userId, isActive: true },
      include: { days: { orderBy: { order: "asc" }, include: { exercises: { orderBy: { order: "asc" }, include: { exercise: { select: { name: true } } } } } } },
    }),
    prisma.workoutSession.findMany({
      where: { userId },
      orderBy: { completedAt: "desc" },
      take: 5,
      select: { name: true, completedAt: true, effort: true },
    }),
  ]);

  const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const context = [
    "About the person:",
    `- Name: ${user.name}`,
    user.birthYear ? `- Age: ${new Date().getFullYear() - user.birthYear}` : null,
    `- Goal: ${user.goal.replace("_", " ").toLowerCase()} · Experience: ${user.experience.toLowerCase()} · Equipment: ${user.equipment.replace("_", " ").toLowerCase()}`,
    user.weightKg ? `- Weight: ${Math.round(user.weightKg)} kg` : null,
    `- Preferred units: ${user.units === "IMPERIAL" ? "pounds/miles" : "kilograms/kilometers"}`,
    activePlan
      ? `\nActive plan "${activePlan.name}":\n${activePlan.days
          .map((d) => `- ${d.weekday !== null ? weekdays[d.weekday] : "Any day"} · ${d.name}: ${d.exercises.map((e) => e.exercise.name).join(", ")}`)
          .join("\n")}`
      : "\nNo active plan yet.",
    recent.length
      ? `\nRecent workouts:\n${recent.map((w) => `- ${w.name} on ${w.completedAt.toISOString().slice(0, 10)}${w.effort ? ` (effort ${w.effort}/10)` : ""}`).join("\n")}`
      : "\nNo workouts logged yet.",
  ]
    .filter(Boolean)
    .join("\n");

  const { reply, provider } = await coachChat(context, messages, providers).catch((e: unknown) => {
    throw aiFailure(e);
  });
  // With several built-in providers, this is the one that actually answered.
  res.json({ reply, provider: labelOf(provider), source: provider.source });
});
