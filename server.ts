import express from "express";
import type { Request, Response } from "express";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { GoogleGenAI, Type } from "@google/genai";

// Load local .env if present (Node 22+)
try {
  if (typeof (process as unknown as { loadEnvFile?: () => void }).loadEnvFile === "function") {
    (process as unknown as { loadEnvFile: () => void }).loadEnvFile();
  }
} catch {
  // .env file is optional
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const MODEL_NAME = "gemini-4-hydrogen";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY || process.env.API_KEY;
  if (!apiKey) {
    throw new Error(
      "Gemini API key is not configured. Please check your key in the Settings > Secrets panel."
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

interface InterpretRequestBody {
  base64Image?: string;
  currentTime?: string;
  userDay?: string;
  profile?: {
    hasDisabilityPermit?: boolean;
    hasResidentPermit?: boolean;
    residentArea?: string;
    hasLoadingVehicle?: boolean;
    hasHorseCarriage?: boolean;
    hasBusPermit?: boolean;
    hasTaxiPermit?: boolean;
  };
  location?: {
    lat?: number;
    lng?: number;
  };
}

async function startServer() {
  const app = express();

  app.use((req: Request, res: Response, next) => {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: "15mb" }));
  app.use(
    (
      err: { status?: number; type?: string; message?: string },
      req: Request,
      res: Response,
      next: (err?: unknown) => void
    ) => {
      if (req.path.startsWith("/api/") && err) {
        if (err.type === "entity.too.large") {
          res.status(413).json({
            error: "The photo is too large to analyze. Please try a smaller photo.",
          });
          return;
        }
        res.status(err.status || 400).json({
          error: "Invalid request payload. Please try scanning the sign again.",
        });
        return;
      }
      next(err);
    }
  );

  app.get("/_health", (_req: Request, res: Response) => {
    res.status(200).send("OK");
  });

  app.post("/api/interpret-sign", async (req: Request, res: Response) => {
    try {
      const { base64Image, currentTime, userDay, profile, location } =
        (req.body || {}) as InterpretRequestBody;

      if (!base64Image || typeof base64Image !== "string") {
        res.status(400).json({ error: "Missing parking sign image data." });
        return;
      }

      let mimeType = "image/jpeg";
      let base64Data = base64Image.trim();
      if (base64Data.startsWith("data:") && base64Data.includes(",")) {
        const [header, payload] = base64Data.split(",", 2);
        const match = header.match(/^data:([^;]+);base64$/i);
        if (match && match[1]) {
          mimeType = match[1].trim().toLowerCase();
        }
        base64Data = (payload || "").trim();
      }

      if (!base64Data || !/^[A-Za-z0-9+/=_\s-]+$/.test(base64Data)) {
        res.status(400).json({
          error: "The captured image was empty or invalid. Please take another photo.",
        });
        return;
      }

      const locationContext =
        location &&
        typeof location.lat === "number" &&
        typeof location.lng === "number"
          ? `Location: Lat ${location.lat.toFixed(4)}, Lng ${location.lng.toFixed(4)}.`
          : "Location not provided.";

      const safeProfile = profile || {};
      const permitContext = `
        USER PERMITS & VEHICLE TYPE (EXEMPTIONS):
        - Disability Permit (MPS/ADP): ${Boolean(safeProfile.hasDisabilityPermit)}
        - Resident Permit / Designated permit zone: ${Boolean(safeProfile.hasResidentPermit)} (Zone: ${safeProfile.residentArea || "N/A"})
        - Loading Vehicle (Truck/Commercial): ${Boolean(safeProfile.hasLoadingVehicle)}
        - Horse carriage: ${Boolean(safeProfile.hasHorseCarriage)}
        - Bus Permit / Authorized Vehicle: ${Boolean(safeProfile.hasBusPermit)}
        - Taxi: ${Boolean(safeProfile.hasTaxiPermit)}
      `;

      const prompt = `
        Analyze the provided image of Australian parking sign(s).

        TASK 1: VALIDATE IMAGE QUALITY & CONTENT
        If you cannot read the sign clearly, set the code below and explain why in SIMPLE ENGLISH.
        1. BLURRY: The photo is too blurry or has too much glare.
        2. NO_SIGN: I can't see an Australian parking sign in this photo.
        3. MULTIPLE_SIGNS: There are too many different sign poles. Try to scan just one.
        4. AMBIGUOUS: The signs are confusing or blocked.

        TASK 2: INTERPRET RULES (If code is SUCCESS)
        Current Time: ${currentTime || "Unknown"}
        Current Day: ${userDay || "Unknown"}
        ${locationContext}
        ${permitContext}

        AUSTRALIAN PARKING LOGIC RULES:
        1. TIME LIMITS: '1P' means 1 hour, '2P' means 2 hours, '1/2P' means 30 mins, etc.
        2. PAYMENT: Parking is ONLY "Paid" if the sign explicitly contains keywords like "METER", "TICKET", "PAY", "PAID", or "FEES" for the CURRENT time slot.
        3. FREE PARKING: If the sign mentions "METER" for weekdays but NOT for the current time/day (e.g. Sunday), the parking is FREE for that slot.
        4. ABSENCE OF METER: If there is no mention of payment keywords for the current applicable rule, it is FREE. Do NOT assume it is paid just because it is a timed zone.

        OUTPUT GUIDELINES:
        - LANGUAGE: Use very simple English. Avoid technical jargon.
        - SUMMARY: The 'summary' field MUST explicitly state if parking is "Free" or "Paid" (e.g., "1 hour Free parking", "Unlimited Paid parking").
        - RULES: ALWAYS list the standard rules (the rules that would apply if the user DID NOT have a permit) even if you apply a permit exemption.
        - PERMIT_APPLIED: If a Resident Permit is applied, clarify that it only applies IF the user's zone matches the sign's zone.
        - RESULTS: Return JSON with errorInfo and results.
      `;

      const ai = getAiClient();
      const MAX_RETRIES = 2;
      let lastError: unknown = null;

      const parseJsonObject = (rawText: string): Record<string, unknown> => {
        let cleaned = rawText.trim();
        if (cleaned.startsWith("```")) {
          cleaned = cleaned
            .replace(/^```(?:json)?\s*/i, "")
            .replace(/\s*```$/, "")
            .trim();
        }
        const parsed = JSON.parse(cleaned);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("EMPTY_OR_INVALID_JSON");
        }
        return parsed as Record<string, unknown>;
      };

      const extractResponseText = (
        response: Awaited<ReturnType<typeof ai.models.generateContent>>
      ): string => {
        const direct = response.text?.trim();
        if (direct) return direct;

        const parts = response.candidates?.[0]?.content?.parts;
        if (!Array.isArray(parts)) return "";

        return parts
          .filter(
            (part): part is { text: string; thought?: boolean } =>
              Boolean(part) &&
              typeof (part as { text?: unknown }).text === "string" &&
              (part as { thought?: unknown }).thought !== true
          )
          .map((part) => part.text)
          .join("")
          .trim();
      };

      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
          const response = await ai.models.generateContent({
            model: MODEL_NAME,
            contents: [
              {
                role: "user",
                parts: [
                  { inlineData: { mimeType, data: base64Data } },
                  { text: prompt },
                ],
              },
            ],
            config: {
              responseMimeType: "application/json",
              responseSchema: {
                type: Type.OBJECT,
                properties: {
                  errorInfo: {
                    type: Type.OBJECT,
                    properties: {
                      code: {
                        type: Type.STRING,
                        enum: [
                          "BLURRY",
                          "NO_SIGN",
                          "MULTIPLE_SIGNS",
                          "AMBIGUOUS",
                          "SUCCESS",
                        ],
                      },
                      message: { type: Type.STRING },
                      suggestion: { type: Type.STRING },
                    },
                    required: ["code", "message", "suggestion"],
                  },
                  results: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        direction: {
                          type: Type.STRING,
                          enum: ["left", "right", "general"],
                        },
                        status: {
                          type: Type.STRING,
                          enum: ["ALLOWED", "FORBIDDEN", "RESTRICTED", "UNKNOWN"],
                        },
                        canParkNow: { type: Type.BOOLEAN },
                        summary: { type: Type.STRING },
                        explanation: { type: Type.STRING },
                        rules: {
                          type: Type.ARRAY,
                          items: { type: Type.STRING },
                        },
                        permitRequired: { type: Type.BOOLEAN },
                        permitApplied: { type: Type.STRING },
                        nextStatusChange: { type: Type.STRING },
                        timeRemainingMinutes: { type: Type.NUMBER },
                      },
                      required: [
                        "direction",
                        "status",
                        "canParkNow",
                        "summary",
                        "explanation",
                        "rules",
                        "permitRequired",
                      ],
                    },
                  },
                },
                required: ["errorInfo", "results"],
              },
            },
          });

          const resultText = extractResponseText(response);
          if (!resultText) {
            const candidate = response.candidates?.[0];
            const finishReason = candidate?.finishReason || "UNKNOWN";
            const blockReason = response.promptFeedback?.blockReason;
            console.warn("Empty Gemini response in /api/interpret-sign:", {
              attempt,
              model: MODEL_NAME,
              finishReason,
              blockReason,
              candidateCount: response.candidates?.length ?? 0,
              partKeys:
                candidate?.content?.parts?.map((p) => Object.keys(p || {})) ?? [],
              usageMetadata: response.usageMetadata,
            });

            const blockedReasons = new Set([
              "SAFETY",
              "IMAGE_SAFETY",
              "PROHIBITED_CONTENT",
              "BLOCKLIST",
              "SPII",
            ]);
            if (blockReason || blockedReasons.has(String(finishReason))) {
              const err = new Error(
                "The AI couldn't process this image due to safety filters. Please try a clearer photo of just the parking sign."
              );
              (err as { noRetry?: boolean }).noRetry = true;
              throw err;
            }

            if (finishReason === "MAX_TOKENS") {
              throw new Error(
                "TRANSIENT_EMPTY: The AI response was cut off before finishing. Please try again."
              );
            }

            throw new Error(
              "TRANSIENT_EMPTY: The AI didn't give an answer. Please try again."
            );
          }

          let parsed: Record<string, unknown>;
          try {
            parsed = parseJsonObject(resultText);
          } catch (parseErr) {
            console.warn("Invalid JSON from Gemini in /api/interpret-sign:", {
              attempt,
              model: MODEL_NAME,
              snippet: resultText.slice(0, 300),
              error:
                parseErr instanceof Error ? parseErr.message : String(parseErr),
            });
            throw new Error(
              "TRANSIENT_EMPTY: The AI didn't give an answer. Please try again."
            );
          }

          res.status(200).json(parsed);
          return;
        } catch (err: unknown) {
          lastError = err;
          const noRetry = Boolean((err as { noRetry?: boolean })?.noRetry);
          const message =
            err instanceof Error ? err.message : String(err || "Unknown error");
          const lower = message.toLowerCase();
          const isTransient =
            !noRetry &&
            (lower.includes("transient_empty") ||
              lower.includes("503") ||
              lower.includes("overloaded") ||
              lower.includes("unavailable") ||
              lower.includes("high demand") ||
              lower.includes("429") ||
              lower.includes("resource_exhausted"));

          if (isTransient && attempt < MAX_RETRIES) {
            const backoffTime = Math.pow(2, attempt) * 1000 + Math.random() * 500;
            await sleep(backoffTime);
            continue;
          }
          throw err;
        }
      }

      throw lastError || new Error("Failed to interpret parking sign.");
    } catch (error: unknown) {
      console.error("Error in /api/interpret-sign:", error);
      const rawMessage =
        error instanceof Error ? error.message : String(error || "Analysis failed.");
      const cleanMessage = rawMessage.replace(/^TRANSIENT_EMPTY:\s*/i, "");
      const lower = cleanMessage.toLowerCase();

      if (
        lower.includes("permission_denied") ||
        lower.includes("api_key_invalid") ||
        lower.includes("api key not valid")
      ) {
        res.status(403).json({
          error:
            "Gemini API key is invalid or missing permissions. Please check your key in Settings > Secrets.",
        });
        return;
      }

      if (lower.includes("resource_exhausted") || lower.includes("429")) {
        res.status(429).json({
          error:
            "AI is busy or rate limit reached. Please wait a moment and try again.",
        });
        return;
      }

      if (
        lower.includes("503") ||
        lower.includes("overloaded") ||
        lower.includes("unavailable") ||
        lower.includes("high demand")
      ) {
        res.status(503).json({
          error:
            "AI is Busy. Too many people are scanning signs right now. Please wait a moment and try again.",
        });
        return;
      }

      if (lower.includes("unable to process input image")) {
        res.status(400).json({
          error:
            "The captured image could not be processed. Please take a clearer photo and try again.",
        });
        return;
      }

      res.status(500).json({ error: cleanMessage });
    }
  });

  const distPath = path.resolve(__dirname, "dist");
  const indexHtmlPath = path.join(distPath, "index.html");
  const hasDist = fs.existsSync(indexHtmlPath);
  const useDevMiddleware =
    process.env.NODE_ENV === "development" ||
    (!hasDist && process.env.NODE_ENV !== "production");

  if (!useDevMiddleware) {
    if (hasDist) {
      app.use(express.static(distPath));
      app.use((_req: Request, res: Response) => {
        res.sendFile(indexHtmlPath);
      });
    } else {
      console.warn(
        `Static build not found at ${indexHtmlPath}. Run "npm run build" before starting in production.`
      );
      app.use((_req: Request, res: Response) => {
        res.status(503).json({
          error: "Application build is missing. Please run npm run build.",
        });
      });
    }
  } else {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  }

  const httpServer = app.listen(PORT, "0.0.0.0", () => {
    const mode = useDevMiddleware ? "vite-dev" : hasDist ? "static-dist" : "api-only";
    console.log(
      `Parking Sign Reader server running on http://0.0.0.0:${PORT} (mode: ${mode}, NODE_ENV: ${process.env.NODE_ENV || "unset"})`
    );
  });

  httpServer.on("error", (err) => {
    console.error(`HTTP server failed to bind on port ${PORT}:`, err);
    process.exit(1);
  });

  process.on("SIGTERM", () => {
    httpServer.close(() => {
      process.exit(0);
    });
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
