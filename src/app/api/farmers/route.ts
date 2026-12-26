import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { farmerInputSchema } from "@/lib/validators/farmer";
import { requireAdminApi } from "@/lib/auth/dal";
import { notifyAdminChange } from "@/lib/realtime/bus";

export async function GET(req: NextRequest) {
  // Defence in depth: src/proxy.ts is only a first filter, so every admin handler re-checks the session.
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const page = Number(req.nextUrl.searchParams.get("page") ?? "1");
  const pageSize = Number(req.nextUrl.searchParams.get("pageSize") ?? "10");
  // This used to accept a search term and quietly ignore it, so a filtered request came back
  // as the full list and looked like a result. It now filters, on the same fields as the page.
  const q = (req.nextUrl.searchParams.get("q") ?? req.nextUrl.searchParams.get("search") ?? "").trim();
  const where = q
    ? {
        OR: [
          { name: { contains: q, mode: "insensitive" as const } },
          { location: { contains: q, mode: "insensitive" as const } },
          { whatsappNumber: { contains: q } },
        ],
      }
    : {};

  const [farmers, total] = await Promise.all([
    prisma.farmer.findMany({
      where,
      orderBy: { createdAt: "desc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      include: {
        treatments: { orderBy: { createdAt: "desc" }, take: 1 },
      },
    }),
    prisma.farmer.count({ where }),
  ]);

  return NextResponse.json({ farmers, total, page, pageSize });
}

export async function POST(req: NextRequest) {
  // Defence in depth: src/proxy.ts is only a first filter, so every admin handler re-checks the session.
  const auth = await requireAdminApi();
  if (!auth.ok) return auth.response;

  const body = await req.json();
  const parsed = farmerInputSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  // Farmers added before numbers were normalised are stored as "03...", which the unique index
  // does not see as the same number, so both spellings are checked.
  const number = parsed.data.whatsappNumber;
  const spellings = number.startsWith("+92") ? [number, `0${number.slice(3)}`] : [number];
  const existing = await prisma.farmer.findFirst({ where: { whatsappNumber: { in: spellings } }, select: { name: true } });
  if (existing) {
    return NextResponse.json(
      { error: `This WhatsApp number is already saved for "${existing.name}". Search for that farmer, or use a different number.` },
      { status: 409 }
    );
  }

  let farmer;
  try {
    farmer = await prisma.farmer.create({ data: parsed.data });
  } catch (err) {
    // Two saves at the same moment can both pass the check above.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return NextResponse.json({ error: "This WhatsApp number is already saved for another farmer." }, { status: 409 });
    }
    throw err;
  }
  // Admin feed only: a farm nobody has logged into yet has no portal to update.
  notifyAdminChange("farmer");
  return NextResponse.json({ farmer }, { status: 201 });
}
