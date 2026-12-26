import type { Farmer, Message } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { notifyFarmerChange } from "@/lib/realtime/bus";
import { whatsapp } from "./index";
import type { MetaWebhookPayload, MetaInboundMessage } from "./types";
import { runDiagnosis, textTurn, imageTurn, audioTurn } from "@/lib/ai/diagnose";
import { priorConversation } from "@/lib/ai/conversation";
import { buildFarmerReply } from "@/lib/ai/buildFarmerReply";
import { transcribeProvider } from "@/lib/ai/transcribe";
import type { DiseaseCode } from "@/lib/ai/diseaseProtocol";
import type { ChatTurn } from "@/lib/ai/provider";

const CONTENT_TYPE_MAP: Record<MetaInboundMessage["type"], "TEXT" | "IMAGE" | "VOICE" | "VIDEO"> = {
  text: "TEXT",
  image: "IMAGE",
  audio: "VOICE",
  video: "VIDEO",
};

function toE164(rawNumber: string): string {
  return rawNumber.startsWith("+") ? rawNumber : `+${rawNumber}`;
}

/**
 * whatsapp.sendText() is a freeform message — Meta rejects it outright if the
 * farmer's 24h session window has closed (they haven't messaged recently).
 * None of the three send call sites below were guarded against this: an
 * unguarded rejection here threw uncaught all the way past this module,
 * crashing the whole webhook request instead of just skipping that one reply.
 * Confirmed live: a plain-text simulate against a farmer whose window had
 * closed overnight produced exactly this uncaught failure.
 */
async function safeSendText(to: string, body: string): Promise<string | null> {
  try {
    const result = await whatsapp.sendText(to, body);
    return result.messageId;
  } catch (err) {
    console.error(`[whatsapp] sendText failed (likely closed session window) to=${to}:`, err);
    return null;
  }
}

/**
 * The single code path driven by BOTH the real Meta webhook route and the demo's
 * /api/whatsapp/simulate route (which fabricates a payload in this exact shape).
 * This guarantees the demo exercises the real integration logic, not a shortcut.
 */
export async function handleInboundWebhook(payload: MetaWebhookPayload): Promise<{ handled: number }> {
  let handled = 0;

  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      for (const msg of change.value.messages ?? []) {
        await processInboundMessage(msg);
        handled++;
      }
    }
  }

  return { handled };
}

async function processInboundMessage(msg: MetaInboundMessage) {
  // Dedupe on whatsappMessageId — a real Meta webhook can redeliver the same event.
  const existing = await prisma.message.findUnique({ where: { whatsappMessageId: msg.id } });
  if (existing) return;

  // Meta's Cloud API sends `from` as bare digits with country code (e.g.
  // "923126334747"), but every farmer is stored E.164-style with a leading
  // "+" (see FarmerForm/seed.ts) — an exact-match lookup on the raw value
  // silently missed every real inbound message, which the demo simulate
  // route never caught since it fabricates `from` from farmer.whatsappNumber
  // (already "+"-prefixed) rather than Meta's real wire format.
  const number = toE164(msg.from);
  let farmer = await prisma.farmer.findUnique({ where: { whatsappNumber: number } });
  if (!farmer && number.startsWith("+92")) {
    // Farmers added before numbers were normalised are stored as "03...".
    farmer = await prisma.farmer.findUnique({ where: { whatsappNumber: `0${number.slice(3)}` } });
  }
  if (!farmer) {
    console.warn(`[whatsapp] inbound message from unknown number ${msg.from}, ignoring`);
    return;
  }

  const contentType = CONTENT_TYPE_MAP[msg.type];
  let textContent = msg.text?.body ?? "";
  let mediaUrl: string | null = null;
  let resolvedImage: { base64: string; mimeType: string } | null = null;
  let resolvedAudio: { base64: string; mimeType: string } | null = null;

  if (msg.type === "image") {
    const resolved = await resolveInboundMedia(msg.image);
    if (resolved) {
      mediaUrl = resolved.dataUrl;
      resolvedImage = resolved;
    }
  } else if (msg.type === "audio") {
    // Real Meta voice notes always resolve to actual bytes (fetched via the
    // Media API); the demo simulate panel never sends real audio, only a
    // fabricated caption/hint, so resolution fails there and we fall back to
    // the mock transcript path exactly as before.
    let resolved: { base64: string; mimeType: string; dataUrl: string } | null = null;
    try {
      resolved = await resolveInboundMedia(msg.audio);
    } catch (err) {
      console.warn("[whatsapp] could not resolve inbound audio, falling back to mock transcript:", err);
    }
    if (resolved) {
      mediaUrl = resolved.dataUrl;
      resolvedAudio = resolved;
      // Gemini hears the real audio directly via audioTurn() below — this is
      // just a short placeholder for the DB record, the "VET" keyword
      // shortcut, and conversation-history replay on later turns.
      textContent = msg.audio?.caption || "[voice note]";
    } else {
      textContent = await transcribeProvider.transcribe(
        { mimeType: msg.audio?.mime_type ?? "audio/ogg" },
        msg.audio?.caption
      );
    }
  } else if (msg.type === "video") {
    mediaUrl = msg.video?.link ?? null;
  }

  const inbound = await prisma.message.create({
    data: {
      farmerId: farmer.id,
      direction: "INBOUND",
      senderType: "FARMER",
      contentType,
      // A photo with no caption used to store nothing, which left a hole in the replayed
      // conversation; a short placeholder keeps the exchange intact, as the in-app chat does.
      textContent: textContent || (contentType === "IMAGE" ? "[photo]" : null),
      mediaUrl,
      whatsappMessageId: msg.id,
      rawWebhookPayload: msg as unknown as object,
    },
  });

  // Announced before the AI runs: the admin's Messages page should show that the farmer
  // wrote in straight away, not after however long Gemini takes to answer.
  notifyFarmerChange(farmer.id, "message");

  await respondToFarmerMessage({
    farmer,
    inbound,
    textContent,
    resolvedImage,
    resolvedAudio,
    delivery: whatsappDelivery(farmer.whatsappNumber),
  });
}

/** How the AI's reply reaches the farmer: pushed to their phone, or just stored for the in-app chat. */
export interface Delivery {
  channel: "WHATSAPP" | "IN_APP";
  /** Returns Meta's message id, or null if not delivered (always null in-app). */
  send(text: string): Promise<string | null>;
}

export const whatsappDelivery = (to: string): Delivery => ({ channel: "WHATSAPP", send: (text) => safeSendText(to, text) });
export const inAppDelivery: Delivery = { channel: "IN_APP", send: async () => null };

/**
 * Everything that happens after a farmer's message is stored: VET shortcut, history
 * replay, diagnosis, the guardrailed reply (medicine names only ever come from
 * buildFarmerReply/DISEASE_PROTOCOL), escalation and treatment tracking. Shared by the
 * WhatsApp webhook and the farmer portal's in-app chat so both behave identically,
 * and only the delivery differs.
 */
export interface RespondArgs {
  farmer: Farmer;
  inbound: Message;
  textContent: string;
  resolvedImage: { base64: string; mimeType: string } | null;
  resolvedAudio: { base64: string; mimeType: string } | null;
  delivery: Delivery;
}

export async function respondToFarmerMessage(args: RespondArgs) {
  try {
    await respond(args);
  } finally {
    // One announcement for the whole exchange, in a finally so it still happens on the
    // paths that return early (the VET shortcut) or throw (a failed Gemini call): the
    // farmer's message is already stored either way, and the thread, the alert badge, the
    // vet queue and the admin's message count may all have moved.
    notifyFarmerChange(args.farmer.id, "message");
  }
}

async function respond({ farmer, inbound, textContent, resolvedImage, resolvedAudio, delivery }: RespondArgs) {
  // "VET" trigger — short-circuit straight to escalation without calling the AI.
  if (/\bvet\b/i.test(textContent)) {
    const ackText =
      "Connecting you with our Field Vet team — they will reach out to you shortly.\n" +
      "میں آپ کو ہماری فیلڈ ویٹرنری ٹیم سے جوڑ رہا ہوں، وہ جلد آپ سے رابطہ کریں گے۔";
    const messageId = await delivery.send(ackText);
    if (messageId || delivery.channel === "IN_APP") {
      await prisma.message.create({
        data: {
          farmerId: farmer.id,
          channel: delivery.channel,
          direction: "OUTBOUND",
          senderType: "AI_AGENT",
          contentType: "TEXT",
          textContent: ackText,
          whatsappMessageId: messageId,
        },
      });
    }
    // Still escalate even if the ack couldn't be delivered — the Field Vet
    // queue entry matters more than the confirmation text reaching the farmer.
    await escalateToFieldVet(farmer.id, inbound.id);
    return;
  }

  // The MOST RECENT 20, not the oldest: `asc` with `take` returned the first 20 messages a farmer
  // ever sent, so once a thread passed 20 the model replayed the opening of the conversation for
  // ever and never saw the question being asked.
  const recent = await prisma.message.findMany({
    where: { farmerId: farmer.id, id: { not: inbound.id } },
    orderBy: { createdAt: "desc" },
    take: 20,
  });
  // A photo with no caption carries no language, and our own English instruction beside it made
  // the model answer in English. Tell it which language the farmer was last using.
  const lastLanguage = recent.find((m) => m.detectedLanguage)?.detectedLanguage;
  const photoPrompt =
    "Please analyze this photo for signs of poultry disease." +
    (lastLanguage
      ? ` (The farmer sent the photo without any words. This instruction is not theirs: set detectedLanguage to "${lastLanguage}" and reply in that language and script.)`
      : "");
  // Complete exchanges only, so appending this message below leaves a well-formed request.
  const conversation: ChatTurn[] = priorConversation(recent.reverse());

  let turns: ChatTurn[] = [...conversation, textTurn("user", textContent || "[message]")];
  if (resolvedImage) {
    turns = [
      ...conversation,
      imageTurn(resolvedImage.base64, resolvedImage.mimeType, textContent || photoPrompt),
    ];
  } else if (resolvedAudio) {
    turns = [
      ...conversation,
      audioTurn(
        resolvedAudio.base64,
        resolvedAudio.mimeType,
        "Please listen to this voice note describing a poultry health concern and respond accordingly."
      ),
    ];
  }

  let diagnosis;
  try {
    diagnosis = await runDiagnosis(turns);
  } catch (err) {
    // Even with retries (see geminiProvider.ts), the AI call can still fail —
    // without this, the farmer's message vanishes with zero reply and no
    // visible error. A short bilingual apology beats total silence, and
    // doesn't require a language to already be known since diagnosis never ran.
    console.error("[whatsapp] runDiagnosis failed after retries:", err);
    const fallbackText =
      "Sorry, I'm having trouble responding right now. Please try again in a moment, or reply VET to reach our team directly.\n\n" +
      "Maazrat, is waqt jawab dene mein masla ho raha hai. Baraye meherbani thori dair baad dobara koshish karen, ya 'VET' likh kar hamari team se raabta karen.";
    const messageId = await delivery.send(fallbackText);
    if (messageId || delivery.channel === "IN_APP") {
      await prisma.message.create({
        data: {
          farmerId: farmer.id,
          channel: delivery.channel,
          direction: "OUTBOUND",
          senderType: "AI_AGENT",
          contentType: "TEXT",
          textContent: fallbackText,
          whatsappMessageId: messageId,
        },
      });
    }
    return;
  }
  const reply = buildFarmerReply(diagnosis);

  console.log("SENDING REPLY:", reply.text);
  // A real diagnosis was reached even if delivery fails (e.g. closed window)
  // — still record it and continue to escalation/treatment tracking below,
  // since the farmer's condition doesn't stop being real just because this
  // particular message didn't reach their phone.
  const messageId = await delivery.send(reply.text);

  const outbound = await prisma.message.create({
    data: {
      farmerId: farmer.id,
      channel: delivery.channel,
      direction: "OUTBOUND",
      senderType: "AI_AGENT",
      contentType: "TEXT",
      textContent: reply.text,
      detectedLanguage: diagnosis.detectedLanguage,
      aiDiagnosis: diagnosis as unknown as object,
      whatsappMessageId: messageId,
    },
  });

  if (diagnosis.escalateToVet) {
    await escalateToFieldVet(farmer.id, inbound.id);
    return;
  }

  if (reply.diseaseCode !== "OTHER" && reply.diseaseCode !== "UNKNOWN") {
    await createTreatmentFromDiagnosis(farmer.id, reply.diseaseCode, reply.medicines, outbound.id);
    await prisma.farmer.update({ where: { id: farmer.id }, data: { status: "UNDER_TREATMENT" } });
  }
}

async function createTreatmentFromDiagnosis(
  farmerId: string,
  diseaseCode: Exclude<DiseaseCode, "OTHER" | "UNKNOWN">,
  medicinesGiven: string[],
  sourceMessageId: string
) {
  await prisma.treatment.create({
    data: {
      farmerId,
      diseaseCode,
      medicinesGiven: medicinesGiven as unknown as object,
      status: "SCHEDULED",
      sourceMessageId,
      nextActionAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      nextActionNote: "Follow-up round",
    },
  });
}

/**
 * Resolves an inbound media reference to actual bytes + a data: URL for storage.
 * Demo/simulated messages carry the bytes inline as a data: URL already (see
 * /api/whatsapp/simulate); genuine Meta messages only ever include an `id`, which
 * requires a real fetch via provider.fetchMedia() (see metaCloudProvider.ts).
 */
async function resolveInboundMedia(
  media: { id: string; mime_type: string; link?: string } | undefined
): Promise<{ base64: string; mimeType: string; dataUrl: string } | null> {
  if (!media) return null;

  const inlineMatch = media.link?.match(/^data:(.+);base64,(.*)$/);
  if (inlineMatch) {
    return { mimeType: inlineMatch[1], base64: inlineMatch[2], dataUrl: media.link! };
  }

  const fetched = await whatsapp.fetchMedia(media.id);
  return { ...fetched, dataUrl: `data:${fetched.mimeType};base64,${fetched.base64}` };
}

async function escalateToFieldVet(farmerId: string, triggerMessageId: string) {
  const fieldVet = await prisma.fieldVet.findFirst({ where: { active: true } });
  await prisma.vetEscalation.create({
    data: { farmerId, fieldVetId: fieldVet?.id, triggerMessageId, status: "PENDING" },
  });
  await prisma.farmer.update({ where: { id: farmerId }, data: { status: "ESCALATED" } });
}
