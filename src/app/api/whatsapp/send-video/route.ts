import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdminApi } from "@/lib/auth/dal";
import { assertIntroVideoConfigured, IntroVideoConfigError, sendIntroVideoToFarmer } from "@/lib/whatsapp/introVideo";
import { describeSendError } from "@/lib/whatsapp/sendError";

export async function POST(req: NextRequest) {
  // Defence in depth: src/proxy.ts is only a first filter, so every admin handler re-checks the session.
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const { farmerId } = await req.json();
  if (!farmerId) return NextResponse.json({ error: "farmerId is required" }, { status: 400 });

  const farmer = await prisma.farmer.findUnique({ where: { id: farmerId }, select: { id: true, whatsappNumber: true } });
  if (!farmer) return NextResponse.json({ error: "Farmer not found" }, { status: 404 });

  try {
    assertIntroVideoConfigured();
  } catch (err) {
    if (err instanceof IntroVideoConfigError) return NextResponse.json({ error: err.message }, { status: 500 });
    throw err;
  }

  let outcome;
  try {
    outcome = await sendIntroVideoToFarmer(farmer);
  } catch (err) {
    // Without this, Next.js swallows the thrown error into an opaque, bodyless
    // 500 in production — masking the reason (bad token, unapproved template,
    // closed window, etc.) callers need to fix a failed send. Meta's exact
    // response is logged; the admin sees the plain-language version.
    console.error(`[send-video] send failed for farmer ${farmer.id}:`, err);
    return NextResponse.json({ error: describeSendError(err) }, { status: 502 });
  }

  return NextResponse.json({
    message: outcome.message,
    provider: process.env.WHATSAPP_PROVIDER === "meta" ? "meta" : "mock",
    channel: outcome.windowOpen ? "freeform" : "template",
  });
}
