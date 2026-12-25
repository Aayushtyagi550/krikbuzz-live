export interface LlmConfig {
  provider: "gemini" | "groq";
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface LlmClient {
  readonly enabled: boolean;
  generateText(prompt: string, systemPrompt?: string): Promise<string | null>;
}

const DEFAULT_GEMINI_MODEL = "gemini-flash-lite-latest";
const DEFAULT_GROQ_MODEL = "llama-3.1-8b-instant";

export function createLlmClient(config: LlmConfig): LlmClient {
  const apiKey = config.apiKey.trim();
  const enabled = apiKey.length > 0;
  const timeoutMs = config.timeoutMs ?? 3500;
  const fetchFn = config.fetchFn ?? fetch;
  const model =
    config.model && config.model.trim().length > 0
      ? config.model.trim()
      : config.provider === "groq"
        ? DEFAULT_GROQ_MODEL
        : DEFAULT_GEMINI_MODEL;

  return {
    enabled,
    async generateText(prompt: string, systemPrompt?: string): Promise<string | null> {
      if (!enabled) {
        return null;
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        if (config.provider === "groq") {
          const messages: Array<{ role: "system" | "user"; content: string }> = [];
          if (systemPrompt) {
            messages.push({ role: "system", content: systemPrompt });
          }
          messages.push({ role: "user", content: prompt });

          const res = await fetchFn("https://api.groq.com/openai/v1/chat/completions", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              messages,
              temperature: 0.2,
              max_tokens: 120,
            }),
            signal: controller.signal,
          });

          if (!res.ok) {
            return null;
          }
          const data = (await res.json()) as {
            choices?: Array<{ message?: { content?: string } }>;
          };
          const text = data.choices?.[0]?.message?.content?.trim();
          return text || null;
        }

        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          model
        )}:generateContent?key=${encodeURIComponent(apiKey)}`;

        const payload: Record<string, unknown> = {
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 120 },
        };
        if (systemPrompt) {
          payload.systemInstruction = { parts: [{ text: systemPrompt }] };
        }

        const res = await fetchFn(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        if (!res.ok) {
          return null;
        }
        const data = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        };
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        return text || null;
      } catch {
        // Timeouts, aborts, network errors, and quota errors safely fall back to caller templates.
        return null;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
