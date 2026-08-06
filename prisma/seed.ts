import "dotenv/config"; // MUST be first — tsx does not auto-load .env; @/lib/db/client needs DATABASE_URL
import { readFileSync } from "node:fs";
import path from "node:path";
import { prisma } from "@/lib/db/client";
import type { Prisma } from "@/app/generated/prisma/client";

// Campaign rows live in prisma/campaigns.json (env-specific FKs + timestamps stripped).
// To CAPTURE the current campaigns from a live DB (e.g. the Pi), regenerate that file via
// the psql export in openreply/README.md → "Reseed campaigns". To APPLY them to any DB,
// run this seed from the repo root: `npm run db:seed`. Idempotency keys on the row `id`.
type SeedCampaign = Omit<
  Prisma.AutomationUncheckedCreateInput,
  "workspaceId" | "instagramAccountId" | "createdAt" | "updatedAt"
>;

const CAMPAIGNS_PATH = path.join(process.cwd(), "prisma", "campaigns.json");

function loadCampaigns(): SeedCampaign[] {
  let raw: string;
  try {
    raw = readFileSync(CAMPAIGNS_PATH, "utf8");
  } catch {
    throw new Error(`Could not read ${CAMPAIGNS_PATH} — run the seed from the repo root (APP_DIR).`);
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`${CAMPAIGNS_PATH} must contain a JSON array of campaigns.`);
  }
  return parsed as SeedCampaign[];
}

async function main() {
  const campaigns = loadCampaigns();

  const workspace = await prisma.workspace.findFirst();
  if (!workspace) {
    throw new Error(
      "No Workspace found — connect Instagram (OAuth) first so a workspace + account exist, then reseed."
    );
  }

  const account = await prisma.instagramAccount.findFirst({
    where: { workspaceId: workspace.id },
    orderBy: { connectedAt: "desc" },
  });
  if (!account) {
    throw new Error(
      `Workspace ${workspace.id} has no InstagramAccount — connect Instagram first, then reseed.`
    );
  }

  if (campaigns.length === 0) {
    console.warn("prisma/campaigns.json is empty — nothing to seed. Populate it via the export first.");
  }

  for (const campaign of campaigns) {
    const { id, ...rest } = campaign;
    if (!id) {
      console.warn(`  skipped "${campaign.name ?? "(unnamed)"}" — no id in campaigns.json`);
      continue;
    }
    await prisma.automation.upsert({
      where: { id },
      create: { ...rest, id, workspaceId: workspace.id, instagramAccountId: account.id },
      update: { ...rest, workspaceId: workspace.id, instagramAccountId: account.id },
    });
    console.log(`  upserted "${campaign.name}" (${id})`);
  }

  console.log(
    `Seeded ${campaigns.length} campaign(s) → workspace ${workspace.id}, account @${account.username}.`
  );
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (error) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });
