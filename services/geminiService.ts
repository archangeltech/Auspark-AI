import { Capacitor } from "@capacitor/core";
import { ParkingInterpretation, UserProfile } from "../types.ts";

const getInterpretEndpoint = (): string => {
  const configuredBaseUrl = (import.meta.env.VITE_API_BASE_URL || "")
    .trim()
    .replace(/\/+$/, "");

  if (configuredBaseUrl) {
    return `${configuredBaseUrl}/api/interpret-sign`;
  }

  if (Capacitor.isNativePlatform()) {
    throw new Error(
      "Mobile backend URL is not configured. Set VITE_API_BASE_URL to your deployed server URL, rebuild, and run npx cap sync android."
    );
  }

  return "/api/interpret-sign";
};

export const interpretParkingSign = async (
  base64Image: string,
  currentTime: string,
  userDay: string,
  profile: UserProfile,
  location?: { lat: number; lng: number }
): Promise<ParkingInterpretation> => {
  const endpoint = getInterpretEndpoint();

  try {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        base64Image,
        currentTime,
        userDay,
        profile,
        location,
      }),
    });

    const contentType = response.headers.get("content-type") || "";
    const isJson = contentType.includes("application/json");
    const rawBody = await response.text().catch(() => "");
    let data: (ParkingInterpretation & { error?: string }) | null = null;
    let parseFailed = false;

    if (isJson && rawBody.trim()) {
      try {
        data = JSON.parse(rawBody);
      } catch {
        parseFailed = true;
      }
    }

    if (!response.ok) {
      const message =
        data?.error ||
        `Server returned error (${response.status}). Please try again.`;
      throw new Error(message);
    }

    if (!isJson) {
      throw new Error(
        "The backend endpoint returned an HTML page instead of JSON. Ensure the Node server (server.ts) is running and VITE_API_BASE_URL points to it."
      );
    }

    if (!rawBody.trim()) {
      throw new Error(
        "The server returned an empty response. Please try again."
      );
    }

    if (parseFailed || !data) {
      throw new Error(
        "The server returned an invalid response. Please try again."
      );
    }

    return data;
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      throw new Error(
        "Internet Lost. We couldn't talk to our servers. Please check your signal or Wi-Fi."
      );
    }
    throw error;
  }
};
