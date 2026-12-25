import { z } from "zod";

export const createChatSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, "Message cannot be empty")
    .max(400, "Message must be at most 400 characters"),
});

export type CreateChatInput = z.infer<typeof createChatSchema>;
