import type { Metadata } from "next";

import { prisma } from "@/lib/prisma";

import { OfferCoachClient, type SeededOfferApplication } from "./offer-coach-client";

export const metadata: Metadata = { title: "Offers" };

/** Salary Negotiation & Offer Comparison Coach (Feature #8). */
export default async function OffersPage() {
  let seededOffers: SeededOfferApplication[] = [];
  try {
    const apps = await prisma.application.findMany({
      where: { status: "OFFER" },
      select: { id: true, company: true, role: true, location: true },
      orderBy: { updatedAt: "desc" },
      take: 6,
    });
    seededOffers = apps.map((app) => ({
      id: app.id,
      company: app.company || "Offer",
      role: app.role || "Role",
      location: app.location || "",
    }));
  } catch {
    // Allow standalone calculator usage even if no DB rows exist yet.
    seededOffers = [];
  }

  return <OfferCoachClient seededOffers={seededOffers} />;
}
