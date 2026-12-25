import { z } from "zod";

export const BUCKETS = ["0-5", "6-10", "11+"] as const;
export type PredictionBucket = (typeof BUCKETS)[number];

export const createPredictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(20),
  bucket: z.enum(BUCKETS),
});

export type CreatePredictionInput = z.infer<typeof createPredictionSchema>;
