import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdminApi } from "@/lib/auth/dal";
import { looksMadeUp, normalizePhone } from "@/lib/auth/phone";
import { notifyAdminChange } from "@/lib/realtime/bus";
import { assertIntroVideoConfigured, IntroVideoConfigError, sendIntroVideoToFarmer } from "@/lib/whatsapp/introVideo";
import { describeSendError } from "@/lib/whatsapp/sendError";

/** A ceiling on one click, matching the broadcast route's — a mis-click shouldn't start an hour-long job. */
const MAX_RECIPIENTS = 500;

/**
 * Sends the Dr. Hen intro video to every farmer, one click. Reuses the exact same
 * per-farmer logic as the single-farmer "send intro video" button, so each farmer is
 * reached by whichever route Meta currently accepts from us — the admin never has to
 * fill in a template name or video link by hand.
 *
 * Sends run one at a time (Meta rate-limits per number; a free-plan instance has one
 * core) and the request waits for them all, so the admin sees real sent/failed counts
 * and Meta's actual error text instead of a "started" message that hides a total failure.
 */
export async function POST() {
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  try {
    assertIntroVideoConfigured();
  } catch (err) {
    if (err instanceof IntroVideoConfigError) return NextResponse.json({ error: err.message }, { status: 500 });
    throw err;
  }

  const farmers = await prisma.farmer.findMany({ select: { id: true, whatsappNumber: true }, take: MAX_RECIPIENTS });
  if (farmers.length === 0) return NextResponse.json({ error: "There are no farmers to send to." }, { status: 400 });

  // One send per real number: the same person can be stored as both "0300..." and "+92300...".
  // The normalised record wins because that is the one inbound replies are matched to.
  const byNumber = new Map<string, (typeof farmers)[number]>();
  let skipped = 0;
  for (const farmer of farmers) {
    const number = normalizePhone(farmer.whatsappNumber);
    if (!number || looksMadeUp(number)) skipped += 1;
    else if (!byNumber.has(number) || farmer.whatsappNumber === number) byNumber.set(number, farmer);
  }
  const toSend = [...byNumber.values()];
  const duplicates = farmers.length - skipped - toSend.length;

  let sent = 0;
  let firstError: string | null = null;
  for (const farmer of toSend) {
    try {
      await sendIntroVideoToFarmer(farmer);
      sent += 1;
    } catch (err) {
      // One farmer's failure must never stop the rest — but the admin still needs to
      // know why, so the first failure's reason is returned and Meta's exact error is logged.
      firstError ??= describeSendError(err);
      console.error(`[send-video-all] send failed for farmer ${farmer.id}:`, err);
    }
  }

  notifyAdminChange("broadcast");
  const failed = toSend.length - sent;

  return NextResponse.json({
    farmerCount: farmers.length,
    sent,
    failed,
    skipped,
    duplicates,
    firstError,
    provider: process.env.WHATSAPP_PROVIDER === "meta" ? "meta" : "mock",
  });
}
