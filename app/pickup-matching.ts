import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { getDb } from "../db";
import {
  availabilityWindows,
  bakeryPickupOccurrences,
  driverRideRequests,
  inAppNotifications,
  pantries,
  partnerAccounts,
  routeOffers,
} from "../db/schema";
import { materializeDemoPickupOccurrences } from "./bakery-commitments";
import { isDemoInstitution } from "./demo-mode";
import { requestNetworkAssignments, type OptimizedAssignment } from "./optimizer-service";

type PickupOccurrence = typeof bakeryPickupOccurrences.$inferSelect;

const localDevelopmentFallbackEnabled = () =>
  process.env.NODE_ENV !== "production"
  && process.env.ALLOW_NON_GUROBI_DEVELOPMENT_FALLBACK === "true";

export async function matchNetworkForServiceDate(serviceDate: string) {
  // Demo partners can be booked against their published future schedules. The
  // occurrence is automatically confirmed on its service date; real partners
  // still need to confirm before becoming eligible for assignment.
  await materializeDemoPickupOccurrences(serviceDate);
  const optimized = await requestNetworkAssignments({ serviceDate });
  if (optimized) return materializeOptimizedAssignments(optimized.assignments);
  return { matchedRequests: 0, offered: false, solver: "unavailable" as const };
}

export async function matchConfirmedPickup(pickup: PickupOccurrence, bakeryName: string, bakeryLatitude: number | null, bakeryLongitude: number | null) {
  const db = getDb();
  const networkMatching = await matchNetworkForServiceDate(pickup.serviceDate);
  if (networkMatching.solver === "gurobi") return networkMatching;

  if (!localDevelopmentFallbackEnabled()) {
    return { matchedRequests: 0, offered: false, solver: "unavailable" as const };
  }

  // Explicit, development-only continuity fallback. Production fails closed
  // so every live assignment is backed by the Gurobi model.
  const [requests, pantryRows, pantryAccounts, pantryWindows, pantryConfirmations] = await Promise.all([
    db.select().from(driverRideRequests).where(and(
      eq(driverRideRequests.serviceDate, pickup.serviceDate),
      eq(driverRideRequests.status, "active"),
    )),
    db.select().from(pantries).where(eq(pantries.active, true)),
    db.select({
      organizationId: partnerAccounts.organizationId,
    }).from(partnerAccounts).where(and(
      eq(partnerAccounts.organizationType, "pantry"),
      eq(partnerAccounts.active, true),
    )),
    db.select().from(availabilityWindows).where(and(
      eq(availabilityWindows.organizationType, "pantry"),
      eq(availabilityWindows.paused, false),
    )),
    db.select().from(inAppNotifications).where(and(
      eq(inAppNotifications.recipientType, "pantry"),
      eq(inAppNotifications.eventType, "pantry_window_confirmation"),
      isNotNull(inAppNotifications.acknowledgedAt),
    )),
  ]);
  if (!requests.length || bakeryLatitude === null || bakeryLongitude === null) return { matchedRequests: 0, offered: false };

  const registeredPantryIds = new Set(pantryAccounts.map((account) => account.organizationId));
  const eligiblePantries = pantryRows.filter((pantry) =>
    registeredPantryIds.has(pantry.id)
    && pantry.addressValidationStatus === "validated"
    && pantry.latitude !== null
    && pantry.longitude !== null,
  );
  if (!eligiblePantries.length) return { matchedRequests: 0, offered: false };

  const candidates = requests.flatMap((request) => {
    const bakeryArrival = new Date(Math.max(request.earliestStart.getTime(), pickup.pickupWindowStartsAt.getTime()));
    if (bakeryArrival > pickup.pickupDeadline) return [];
    return eligiblePantries.flatMap((pantry) => {
      const miles = milesBetween(bakeryLatitude, bakeryLongitude, pantry.latitude!, pantry.longitude!);
      const driveMinutes = Math.max(5, Math.ceil((miles / 25) * 60));
      const pantryArrival = new Date(bakeryArrival.getTime() + (5 + driveMinutes) * 60_000);
      const completion = new Date(pantryArrival.getTime() + 5 * 60_000);
      const pantryServiceMode = confirmedPantryServiceModeAt(pantry, pantryArrival, pantryWindows, pantryConfirmations);
      if (completion > request.latestFinish || !pantryServiceMode) return [];
      const priority = 1 / (1 + pantry.deliveriesSevenDays);
      const destinationBonus = request.endZip && pantry.address.includes(request.endZip) ? 5 : 0;
      const score = priority * 20 + destinationBonus - miles;
      return [{ request, pantry, bakeryArrival, pantryArrival, pantryServiceMode, score }];
    });
  });

  const bestCandidateByRequest = new Map<number, typeof candidates[number]>();
  for (const candidate of candidates.sort((a, b) => b.score - a.score)) {
    if (!bestCandidateByRequest.has(candidate.request.id)) bestCandidateByRequest.set(candidate.request.id, candidate);
  }
  const bestByRequest = [...bestCandidateByRequest.values()].sort((a, b) => b.score - a.score);

  const created: Array<typeof routeOffers.$inferSelect> = [];
  for (let index = 0; index < bestByRequest.length; index += 1) {
    const candidate = bestByRequest[index];
    const [existing] = await db.select().from(routeOffers).where(and(
      eq(routeOffers.driverRequestId, candidate.request.id),
      eq(routeOffers.pickupOccurrenceId, pickup.id),
    )).limit(1);
    if (existing) {
      created.push(existing);
      continue;
    }
    const offered = index === 0;
    // This preliminary window is replaced by traffic-aware travel time once the
    // driver shares a live starting location.
    const departureWindowEndsAt = new Date(candidate.bakeryArrival.getTime() - 10 * 60_000);
    const earliestProposedDeparture = new Date(departureWindowEndsAt.getTime() - 30 * 60_000);
    const departureWindowStartsAt = new Date(Math.max(candidate.request.earliestStart.getTime(), earliestProposedDeparture.getTime()));
    const [offer] = await db.insert(routeOffers).values({
      pickupOccurrenceId: pickup.id,
      driverRequestId: candidate.request.id,
      driverId: candidate.request.driverId,
      pantryId: candidate.pantry.id,
      pantryServiceMode: candidate.pantryServiceMode,
      rank: index + 1,
      score: candidate.score,
      estimatedBakeryArrival: candidate.bakeryArrival,
      estimatedPantryArrival: candidate.pantryArrival,
      departureWindowStartsAt,
      departureWindowEndsAt: departureWindowEndsAt < departureWindowStartsAt ? departureWindowStartsAt : departureWindowEndsAt,
      status: offered ? "offered" : "queued",
      offeredAt: offered ? new Date() : null,
      expiresAt: offered ? new Date(Date.now() + 5 * 60_000) : null,
    }).returning();
    created.push(offer);
    if (offered) {
      await db.insert(inAppNotifications).values({
        recipientType: "driver",
        recipientId: candidate.request.driverId,
        eventType: "route_offer",
        title: "A route matches your request",
        body: `Pick up from ${bakeryName} and deliver to ${candidate.pantry.name}. This offer is held for five minutes.`,
        actionRequired: true,
        actionKey: `route-offer:${offer.id}`,
      });
    }
  }
  return { matchedRequests: created.length, offered: created.some((offer) => offer.status === "offered") };
}

async function materializeOptimizedAssignments(assignments: OptimizedAssignment[]) {
  const db = getDb();
  const created: Array<typeof routeOffers.$inferSelect> = [];
  for (const assignment of assignments) {
    const [existingForPickup] = await db.select().from(routeOffers).where(and(
      eq(routeOffers.pickupOccurrenceId, assignment.pickupId),
      // A bakery pickup can only be assigned once while an offer is live.
      // Completed, declined, or cancelled history remains in the database.
      inArray(routeOffers.status, ["offered", "accepted"]),
    )).limit(1);
    if (existingForPickup) continue;
    const [existing] = await db.select().from(routeOffers).where(and(
      eq(routeOffers.driverRequestId, assignment.requestId),
      eq(routeOffers.pickupOccurrenceId, assignment.pickupId),
    )).limit(1);
    if (existing) {
      created.push(existing);
      continue;
    }
    const departureWindowStartsAt = new Date(assignment.departAt);
    const pickupAt = new Date(assignment.pickupAt);
    const departureWindowEndsAt = new Date(Math.min(
      pickupAt.getTime(),
      departureWindowStartsAt.getTime() + 30 * 60_000,
    ));
    const [offer] = await db.insert(routeOffers).values({
      pickupOccurrenceId: assignment.pickupId,
      driverRequestId: assignment.requestId,
      driverId: assignment.driverId,
      pantryId: assignment.pantryId,
      pantryServiceMode: assignment.pantryServiceMode,
      rank: 1,
      score: assignment.score,
      estimatedBakeryArrival: pickupAt,
      estimatedPantryArrival: new Date(assignment.pantryArrivalAt),
      departureWindowStartsAt,
      departureWindowEndsAt,
      status: "offered",
      offeredAt: new Date(),
      expiresAt: new Date(Date.now() + 5 * 60_000),
    }).onConflictDoNothing().returning();
    if (!offer) continue;
    created.push(offer);
    await db.insert(inAppNotifications).values({
      recipientType: "driver",
      recipientId: assignment.driverId,
      eventType: "route_offer",
      title: "A route matches your request",
      body: `Pick up from ${assignment.bakeryName} and deliver to ${assignment.pantryName}. This offer is held for five minutes.`,
      actionRequired: true,
      actionKey: `route-offer:${offer.id}`,
    });
  }
  return { matchedRequests: created.length, offered: created.length > 0, solver: "gurobi" as const };
}

function milesBetween(lat1: number, lon1: number, lat2: number, lon2: number) {
  const toRadians = (value: number) => value * Math.PI / 180;
  const earthMiles = 3958.8;
  const latitudeDelta = toRadians(lat2 - lat1);
  const longitudeDelta = toRadians(lon2 - lon1);
  const a = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(longitudeDelta / 2) ** 2;
  return earthMiles * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function pantryAcceptsAt(pantry: typeof pantries.$inferSelect, arrival: Date) {
  return pantryServiceModeAt(pantry, arrival) !== null;
}

export type PantryWindow = { key: string; serviceMode: "staffed" | "unattended" };

export function confirmedPantryServiceModeAt(
  pantry: typeof pantries.$inferSelect,
  arrival: Date,
  oneTimeWindows: Array<typeof availabilityWindows.$inferSelect> = [],
  confirmations: Array<typeof inAppNotifications.$inferSelect> = [],
): "staffed" | "unattended" | null {
  const window = pantryWindowAt(pantry, arrival, oneTimeWindows);
  if (!window) return null;
  if (window.serviceMode === "unattended") return window.serviceMode;
  if (isDemoInstitution(pantry)) return window.serviceMode;
  return confirmations.some((notification) =>
    notification.recipientId === pantry.id
    && notification.actionKey === `pantry-open:${pantry.id}:${window.key}`
    && notification.acknowledgedAt,
  ) ? "staffed" : null;
}

export function pantryWindowAt(
  pantry: typeof pantries.$inferSelect,
  arrival: Date,
  oneTimeWindows: Array<typeof availabilityWindows.$inferSelect> = [],
): PantryWindow | null {
  const oneTimeWindow = oneTimeWindows.find((window) =>
    window.organizationType === "pantry"
    && window.organizationId === pantry.id
    && !window.paused
    && arrival >= window.startsAt
    && arrival <= window.latestArrival,
  );
  if (oneTimeWindow) return { key: `one-time:${oneTimeWindow.id}`, serviceMode: oneTimeWindow.serviceMode };
  const day = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "America/New_York" }).format(arrival);
  const time = new Intl.DateTimeFormat("en-US", {
    hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/New_York",
  }).format(arrival).replace("24:", "00:");
  const date = bostonDate(arrival);
  try {
    const opens = JSON.parse(pantry.openTime) as Array<{ day: string; time: string; recurrence: string; ordinal: number | null }> | Record<string, string>;
    const latest = JSON.parse(pantry.latestArrival) as Array<{ time: string }> | Record<string, string>;
    const modes = JSON.parse(pantry.serviceModes || "[]") as Array<{ mode?: "staffed" | "unattended" }>;
    if (Array.isArray(opens) && Array.isArray(latest)) {
      const index = opens.findIndex((window, index) => {
        if (window.day !== day || time < window.time || time > (latest[index]?.time ?? "")) return false;
        if (window.recurrence !== "monthly") return true;
        const occurrence = Math.ceil(Number(new Intl.DateTimeFormat("en-US", { day: "numeric", timeZone: "America/New_York" }).format(arrival)) / 7);
        return occurrence === window.ordinal;
      });
      return index < 0 ? null : { key: `recurring:${date}:${index}`, serviceMode: modes[index]?.mode ?? "staffed" };
    }
    const legacyOpens = opens as Record<string, string>;
    return legacyOpens[day] && time >= legacyOpens[day] && time <= (latest as Record<string, string>)[day]
      ? { key: `legacy:${date}:${day}`, serviceMode: "staffed" }
      : null;
  } catch {
    return pantry.recurringDays.split(",").map((value) => value.trim()).includes(day)
      && time >= pantry.openTime && time <= pantry.latestArrival
      ? { key: `legacy:${date}:${day}`, serviceMode: "staffed" }
      : null;
  }
}

export function pantryServiceModeAt(
  pantry: typeof pantries.$inferSelect,
  arrival: Date,
  oneTimeWindows: Array<typeof availabilityWindows.$inferSelect> = [],
): "staffed" | "unattended" | null {
  return pantryWindowAt(pantry, arrival, oneTimeWindows)?.serviceMode ?? null;
}

function bostonDate(value: Date) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(value);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}
