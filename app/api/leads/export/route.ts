import { NextResponse } from "next/server";
import { getCurrentWorkspaceId } from "@/lib/auth";
import { prisma } from "@/lib/db/client";
import { toCsv } from "@/lib/utils/csv";

export const dynamic = "force-dynamic";

// Pinned so the export always has a stable header/column order, even for a
// workspace with zero leads.
const LEAD_EXPORT_COLUMNS = [
  "email",
  "igUsername",
  "igUserId",
  "keyword",
  "state",
  "capturedAt",
  "createdAt",
];

export async function GET() {
  const workspaceId = await getCurrentWorkspaceId();
  if (!workspaceId) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }

  const leads = await prisma.lead.findMany({
    where: { workspaceId },
    orderBy: { capturedAt: "desc" },
    include: {
      automation: { select: { keywords: true } },
    },
  });

  const rows = leads.map((lead) => ({
    email: lead.email ?? "",
    igUsername: lead.igUsername ?? "",
    igUserId: lead.igUserId,
    keyword: lead.automation.keywords.join(", "),
    state: lead.state,
    capturedAt: lead.capturedAt ? lead.capturedAt.toISOString() : "",
    createdAt: lead.createdAt.toISOString(),
  }));

  const csv = toCsv(rows, LEAD_EXPORT_COLUMNS);

  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="leads.csv"',
      "Cache-Control": "no-store",
    },
  });
}
