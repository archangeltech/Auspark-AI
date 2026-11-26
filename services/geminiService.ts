import { ParkingInterpretation, UserProfile } from "../types.ts";

export const interpretParkingSign = async (
  base64Image: string,
  currentTime: string,
  userDay: string,
  profile: UserProfile,
  location?: { lat: number; lng: number }
): Promise<ParkingInterpretation> => {
  try {
    const response = await fetch("/api/interpret-sign", {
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

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      const message =
        data?.error ||
        `Server returned error (${response.status}). Please try again.`;
      throw new Error(message);
    }

    if (!data) {
      throw new Error("The AI didn't give an answer. Please try again.");
    }

    return data as ParkingInterpretation;
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      throw new Error(
        "Internet Lost. We couldn't talk to our servers. Please check your signal or Wi-Fi."
      );
    }
    throw error;
  }
};
