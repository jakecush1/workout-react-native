import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma.js";
import { uid } from "../lib/auth.js";
import { exerciseSelect } from "../lib/plans.js";
import { MuscleEnum } from "../lib/types.js";
import { HttpError } from "../lib/http.js";

export const exercisesRouter = Router();

exercisesRouter.get("/", async (req, res) => {
  const q = z
    .object({ q: z.string().optional(), muscle: MuscleEnum.optional(), type: z.enum(["STRENGTH", "CARDIO", "MOBILITY"]).optional() })
    .parse(req.query);
  const exercises = await prisma.exercise.findMany({
    where: {
      OR: [{ ownerId: null }, { ownerId: uid(req) }],
      ...(q.q ? { name: { contains: q.q, mode: "insensitive" } } : {}),
      ...(q.muscle ? { primaryMuscle: q.muscle } : {}),
      ...(q.type ? { type: q.type } : {}),
    },
    select: exerciseSelect,
    orderBy: { name: "asc" },
  });
  res.json(exercises);
});

const customExercise = z.object({
  name: z.string().trim().min(1).max(60),
  type: z.enum(["STRENGTH", "CARDIO", "MOBILITY"]).default("STRENGTH"),
  primaryMuscle: MuscleEnum,
  equipment: z.enum(["barbell", "dumbbell", "machine", "cable", "bodyweight", "kettlebell", "band", "none"]).default("none"),
  instructions: z.string().max(1000).default(""),
});

const exerciseUpdate = z.object({
  name: z.string().trim().min(1).max(60).optional(),
  type: z.enum(["STRENGTH", "CARDIO", "MOBILITY"]).optional(),
  primaryMuscle: MuscleEnum.optional(),
  equipment: z.enum(["barbell", "dumbbell", "machine", "cable", "bodyweight", "kettlebell", "band", "none"]).optional(),
  instructions: z.string().max(1000).optional(),
});

exercisesRouter.post("/", async (req, res) => {
  const body = customExercise.parse(req.body);
  const exercise = await prisma.exercise.create({
    data: { ...body, secondaryMuscles: [], ownerId: uid(req) },
    select: exerciseSelect,
  });
  res.status(201).json(exercise);
});

// Only exercises the user made themselves can be changed; the built-in library is read-only.
exercisesRouter.put("/:id", async (req, res) => {
  const body = exerciseUpdate.parse(req.body);
  const ex = await prisma.exercise.findFirst({ where: { id: req.params.id, ownerId: uid(req) } });
  if (!ex) throw new HttpError(404, "Exercise not found");
  const exercise = await prisma.exercise.update({ where: { id: ex.id }, data: body, select: exerciseSelect });
  res.json(exercise);
});

// An exercise that is in a plan or a logged workout is only deleted with ?force=1, which also
// takes it out of those plans and removes its logged sets. Without it the answer is a 409 that
// says what would be lost, so the app can ask first.
exercisesRouter.delete("/:id", async (req, res) => {
  const ex = await prisma.exercise.findFirst({ where: { id: req.params.id, ownerId: uid(req) } });
  if (!ex) throw new HttpError(404, "Exercise not found");
  const sets = await prisma.setLog.count({ where: { exerciseId: ex.id } });
  const inPlans = await prisma.planExercise.count({ where: { exerciseId: ex.id } });
  if ((sets || inPlans) && req.query.force !== "1") {
    const parts = [inPlans ? "is in your plans" : null, sets ? `has ${sets} logged set${sets === 1 ? "" : "s"}` : null].filter(Boolean);
    throw new HttpError(409, `This exercise ${parts.join(" and ")}. Deleting it removes it from there too.`);
  }
  await prisma.$transaction([
    prisma.planExercise.deleteMany({ where: { exerciseId: ex.id } }),
    prisma.setLog.deleteMany({ where: { exerciseId: ex.id } }),
    prisma.exercise.delete({ where: { id: ex.id } }),
  ]);
  res.status(204).end();
});
