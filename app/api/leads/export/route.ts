import { NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { toCsv } from "@/lib/utils/csv";
import {
  canManageWorkspace,
  getCurrentWorkspaceContext,
} from "@/lib/workspace-access";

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
  // The export returns PII (captured email addresses), so gate it on the same
  // owner/admin role the automations mutations require — not just any signed-in
  // member.
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json(
      { success: false, error: "Unauthorized" },
      { status: 401 }
    );
  }
  if (!canManageWorkspace(context.role)) {
    return NextResponse.json(
      { success: false, error: "Only owners and admins can export leads" },
      { status: 403 }
    );
  }

  const workspaceId = context.workspaceId;

  // Only export real leads — rows that actually captured an email. Leads still
  // in AWAITING_EMAIL have no address and would otherwise sort to the top
  // (their capturedAt is null). Secondary sort on createdAt keeps the order
  // stable when capturedAt ties or is equal.
  const leads = await prisma.lead.findMany({
    where: { workspaceId, email: { not: null } },
    orderBy: [{ capturedAt: "desc" }, { createdAt: "desc" }],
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
