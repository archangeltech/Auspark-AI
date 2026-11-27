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
      let base64Data = base64Image;
      if (base64Image.startsWith("data:") && base64Image.includes(",")) {
        const [header, payload] = base64Image.split(",", 2);
        const match = header.match(/^data:([^;]+);base64$/i);
        if (match && match[1]) {
          mimeType = match[1];
        }
        base64Data = payload;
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

      for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
        try {
          const response = await ai.models.generateContent({
            model: MODEL_NAME,
            contents: {
              parts: [
                { inlineData: { mimeType, data: base64Data } },
                { text: prompt },
              ],
            },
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

          const resultText = response.text?.trim();
          if (!resultText) {
            throw new Error("The AI didn't give an answer. Please try again.");
          }

          const parsed = JSON.parse(resultText);
          res.status(200).json(parsed);
          return;
        } catch (err: unknown) {
          lastError = err;
          const message =
            err instanceof Error ? err.message : String(err || "Unknown error");
          const lower = message.toLowerCase();
          const isTransient =
            lower.includes("503") ||
            lower.includes("overloaded") ||
            lower.includes("unavailable") ||
            lower.includes("429") ||
            lower.includes("resource_exhausted");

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
      const lower = rawMessage.toLowerCase();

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

      if (lower.includes("503") || lower.includes("overloaded")) {
        res.status(503).json({
          error:
            "AI is Busy. Too many people are scanning signs right now. Please wait a moment and try again.",
        });
        return;
      }

      res.status(500).json({ error: rawMessage });
    }
  });

  const isProd = process.env.NODE_ENV === "production";
  const distPath = path.resolve(__dirname, "dist");

  if (!isProd || !fs.existsSync(distPath)) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distPath));
    app.use((_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Parking Sign Reader server running on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
