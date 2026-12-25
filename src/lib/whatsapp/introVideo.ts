import "server-only";

import { prisma } from "@/lib/prisma";
import { whatsapp } from "./index";
import { isSessionWindowOpen } from "./sessionWindow";
import { notifyFarmerChange } from "@/lib/realtime/bus";

// Before a farmer has ever messaged Dr. Hen, there is no open WhatsApp
// "customer service window", so the FIRST message to them must go through an
// approved Message Template (freeform text/media is rejected by Meta outside
// that window). But once they've messaged us — real webhook inbound, not the
// demo simulate panel — Meta opens a 24h window in which freeform media needs
// no template/approval at all, which is what testing/demo numbers want.
const INTRO_TEMPLATE_NAME = process.env.INTRO_VIDEO_TEMPLATE_NAME;
// Must match the template's actual approved language in Meta's WhatsApp Manager
// exactly — "en" and "en_US" are different templates to Meta's API, and a
// mismatch here fails with "(#132001) Template name does not exist" even when
// the template exists and is approved under the other code.
const INTRO_TEMPLATE_LANGUAGE = process.env.INTRO_VIDEO_TEMPLATE_LANGUAGE || "en_US";
const INTRO_VIDEO_URL = process.env.INTRO_VIDEO_URL;
const INTRO_VIDEO_MEDIA_ID = process.env.INTRO_VIDEO_MEDIA_ID;
export const INTRO_CAPTION = "Hello, how is your chicken? Is it okay? Please send a picture, I will tell you.";

export class IntroVideoConfigError extends Error {}

/** Throws if the env isn't set up for a real (non-mock) send. Checked once, up front. */
export function assertIntroVideoConfigured() {
  if (process.env.WHATSAPP_PROVIDER !== "meta") return;
  if (!INTRO_TEMPLATE_NAME) {
    throw new IntroVideoConfigError(
      "INTRO_VIDEO_TEMPLATE_NAME is not set — create and get an approved video-header template in Meta's WhatsApp Manager first."
    );
  }
  if (!INTRO_VIDEO_MEDIA_ID && !/^https:\/\//.test(INTRO_VIDEO_URL ?? "")) {
    throw new IntroVideoConfigError(
      "Set INTRO_VIDEO_MEDIA_ID, or INTRO_VIDEO_URL to a full https:// URL Meta's servers can fetch — a relative path only works in mock mode."
    );
  }
}

/**
 * Sends the Dr. Hen intro video to one farmer, on whichever route Meta will currently
 * accept from us: the real media message if their 24h session window is open, otherwise
 * the approved template with the video attached as its header. Used both by the
 * single-farmer "send intro video" button and the "send to every farmer" bulk action, so
 * both reach the farmer exactly the same way.
 */
export async function sendIntroVideoToFarmer(farmer: { id: string; whatsappNumber: string }) {
  const windowOpen = await isSessionWindowOpen(farmer.id);

  const result = windowOpen
    ? await whatsapp.sendMedia(farmer.whatsappNumber, INTRO_VIDEO_URL ?? "/videos/intro-demo.mp4", INTRO_CAPTION)
    : await whatsapp.sendTemplate(farmer.whatsappNumber, INTRO_TEMPLATE_NAME ?? "dr_hen_intro", {
        languageCode: INTRO_TEMPLATE_LANGUAGE,
        headerVideo: INTRO_VIDEO_MEDIA_ID ? { id: INTRO_VIDEO_MEDIA_ID } : { link: INTRO_VIDEO_URL ?? "/videos/intro-demo.mp4" },
      });

  const message = await prisma.message.create({
    data: {
      farmerId: farmer.id,
      direction: "OUTBOUND",
      senderType: "ADMIN",
      contentType: windowOpen ? "VIDEO" : "TEMPLATE",
      textContent: INTRO_CAPTION,
      mediaUrl: INTRO_VIDEO_URL ?? "/videos/intro-demo.mp4",
      whatsappMessageId: result.messageId,
    },
  });
  notifyFarmerChange(farmer.id, "message");

  return { message, windowOpen };
}
