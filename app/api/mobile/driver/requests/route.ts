import { createHash } from "crypto";
import { and, desc, eq, gt, inArray, isNotNull, ne } from "drizzle-orm";
import { getDb } from "../../../../../db";
import {
  bakeries,
  bakeryAccessPhotos,
  bakeryPickupOccurrences,
  availabilityWindows,
  driverAccounts,
  driverRideRequests,
  inAppNotifications,
  mobileSessions,
  pantries,
  pantryAccessPhotos,
  partnerAccounts,
  rescueRoutes,
  routeOffers,
} from "../../../../../db/schema";
import { isDemoInstitution } from "../../../../demo-mode";
import { confirmedPantryServiceModeAt, matchNetworkForServiceDate, pantryAcceptsAt } from "../../../../pickup-matching";
import { processDepartureNotifications } from "../../../../departure-notifications";
import { replaceOperationalNotification } from "../../../../operational-notifications";
import { trafficAwareDriveMinutes } from "../../../../google-routes";
import { requestOptimizedRoutes, type OptimizedRoute } from "../../../../optimizer-service";

const tokenHash = (token: string) => createHash("sha256").update(token).digest("hex");

function isAdult(dateOfBirth: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth)) return false;
  const birth = new Date(`${dateOfBirth}T12:00:00Z`);
  const today = new Date();
  return birth <= new Date(Date.UTC(today.getUTCFullYear() - 18, today.getUTCMonth(), today.getUTCDate()));
}

async function currentDriver(request: Request) {
  const token = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1] ?? "";
  if (!token) return null;
  const db = getDb();
  const [session] = await db.select().from(mobileSessions).where(and(
    eq(mobileSessions.tokenHash, tokenHash(token)),
    gt(mobileSessions.expiresAt, new Date()),
    eq(mobileSessions.role, "driver"),
  )).limit(1);
  if (!session) return null;
  const [driver] = await db.select().from(driverAccounts).where(and(
    eq(driverAccounts.id, session.accountId),
    eq(driverAccounts.active, true),
  )).limit(1);
  return driver ?? null;
}

export async function GET(request: Request) {
  const driver = await currentDriver(request);
  if (!driver) return Response.json({ error: "Session expired." }, { status: 401 });
  const url = new URL(request.url);
  const latitude = Number(url.searchParams.get("latitude"));
  const longitude = Number(url.searchParams.get("longitude"));
  const driverLocation = Number.isFinite(latitude) && Number.isFinite(longitude)
    && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180
    ? { latitude, longitude }
    : null;
  if (driverLocation) await getDb().update(driverAccounts).set({
    lastLatitude: driverLocation.latitude,
    lastLongitude: driverLocation.longitude,
    lastLocationAt: new Date(),
  }).where(eq(driverAccounts.id, driver.id));
  await expireAndAdvanceOffers();
  await processDriverConfirmations(driver);
  await processDepartureNotifications(driver.id, driverLocation);
  const db = getDb();
  const [requests, offers, notifications] = await Promise.all([
    db.select().from(driverRideRequests).where(eq(driverRideRequests.driverId, driver.id)).orderBy(desc(driverRideRequests.createdAt)),
    db.select().from(routeOffers).where(eq(routeOffers.driverId, driver.id)).orderBy(desc(routeOffers.createdAt)),
    db.select().from(inAppNotifications).where(and(
      eq(inAppNotifications.recipientType, "driver"),
      eq(inAppNotifications.recipientId, driver.id),
    )).orderBy(desc(inAppNotifications.createdAt)),
  ]);
  const browseRoutes = await buildBrowseRoutes(driverLocation ?? (
    driver.lastLatitude !== null && driver.lastLongitude !== null
      ? { latitude: driver.lastLatitude, longitude: driver.lastLongitude }
      : null
  ));
  const pickupIds = [...new Set(offers.map((offer) => offer.pickupOccurrenceId))];
  const pantryIds = [...new Set(offers.map((offer) => offer.pantryId))];
  const pickups = (await Promise.all(pickupIds.map(async (id) =>
    (await db.select().from(bakeryPickupOccurrences).where(eq(bakeryPickupOccurrences.id, id)).limit(1))[0],
  ))).filter(Boolean);
  const bakeryIds = [...new Set(pickups.map((pickup) => pickup.bakeryId))];
  const bakeryRows = (await Promise.all(bakeryIds.map(async (id) =>
    (await db.select({ id: bakeries.id, name: bakeries.name, address: bakeries.address, dropoffInstructions: bakeries.dropoffInstructions }).from(bakeries).where(eq(bakeries.id, id)).limit(1))[0],
  ))).filter(Boolean);
  const pantryRows = (await Promise.all(pantryIds.map(async (id) =>
    (await db.select({ id: pantries.id, name: pantries.name, address: pantries.address, dropoffInstructions: pantries.dropoffInstructions }).from(pantries).where(eq(pantries.id, id)).limit(1))[0],
  ))).filter(Boolean);
  const [bakeryPhotos, pantryPhotos] = await Promise.all([
    bakeryIds.length ? db.select().from(bakeryAccessPhotos) : Promise.resolve([]),
    pantryIds.length ? db.select().from(pantryAccessPhotos) : Promise.resolve([]),
  ]);
  const visibleNotifications = notifications.filter((notification) => {
    if (notification.eventType === "route_cancelled") return false;
    if (notification.eventType === "pickup_ready") {
      return offers.some((offer) =>
        offer.status === "accepted"
        && offer.pickupReadyAt
        && !["picked_up", "en_route_to_pantry", "arrived_at_pantry", "completed"].includes(offer.deliveryStage),
      );
    }
    if ([
      "route_reserved",
      "route_reconfirmed",
      "departure_window_soon",
      "departure_window_open",
      "departure_window_closing",
      "departure_window_ended",
    ].includes(notification.eventType)) return false;
    const offeredRouteId = notification.actionKey.match(/^route-offer:(\d+)$/)?.[1];
    if (!offeredRouteId) return true;
    return offers.some((offer) => offer.id === Number(offeredRouteId) && offer.status === "offered");
  });

  return Response.json({
    requests,
    offers: offers.map((offer) => {
      const pickup = pickups.find((item) => item.id === offer.pickupOccurrenceId);
      return {
        ...offer,
        pickup,
        bakery: (() => {
          const bakery = bakeryRows.find((item) => item.id === pickup?.bakeryId);
          return bakery ? {
            ...bakery,
            address: offer.status === "accepted" ? bakery.address : "",
            dropoffInstructions: offer.status === "accepted" ? bakery.dropoffInstructions : "",
            photos: offer.status === "accepted" ? bakeryPhotos.filter((photo) => photo.bakeryId === bakery.id).map((photo) => ({ id: photo.id, imageUrl: photo.imageUrl, caption: photo.caption })) : [],
          } : null;
        })(),
        pantry: (() => {
          const pantry = pantryRows.find((item) => item.id === offer.pantryId);
          return pantry ? {
            ...pantry,
            address: offer.status === "accepted" ? pantry.address : "",
            dropoffInstructions: offer.status === "accepted" ? pantry.dropoffInstructions : "",
            photos: offer.status === "accepted" ? pantryPhotos.filter((photo) => photo.pantryId === pantry.id).map((photo) => ({ id: photo.id, imageUrl: photo.imageUrl, caption: photo.caption })) : [],
          } : null;
        })(),
      };
    }),
    notifications: visibleNotifications,
    browseRoutes,
  });
}

export async function POST(request: Request) {
  const driver = await currentDriver(request);
  if (!driver) return Response.json({ error: "Session expired." }, { status: 401 });
  try {
    const body = await request.json() as Record<string, unknown>;
    const serviceDate = validDate(body.serviceDate);
    const earliestStart = validDateTime(body.earliestStart, "Preferred trip start");
    const latestFinish = validDateTime(body.latestFinish, "Preferred trip finish");
    if (latestFinish <= earliestStart) throw new Error("Preferred trip finish must be after the preferred trip start.");
    if (earliestStart <= new Date()) throw new Error("You can’t request a ride in the past. Choose a future date and starting time.");
    const startZip = optionalZip(body.startZip, "Starting ZIP");
    const endZip = optionalZip(body.endZip, "Destination ZIP");
    const maximumExtraMinutes = body.maximumExtraMinutes === null || body.maximumExtraMinutes === undefined || body.maximumExtraMinutes === ""
      ? null : Number(body.maximumExtraMinutes);
    if (maximumExtraMinutes !== null && (!Number.isInteger(maximumExtraMinutes) || maximumExtraMinutes < 0 || maximumExtraMinutes > 240)) {
      throw new Error("Maximum extra driving time must be between 0 and 240 minutes.");
    }
    const [record] = await getDb().insert(driverRideRequests).values({
      driverId: driver.id, serviceDate, earliestStart, latestFinish,
      startZip, endZip, maximumExtraMinutes,
    }).returning();
    await matchNetworkForServiceDate(serviceDate);
    return Response.json({ request: record }, { status: 201 });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Could not save this ride request." }, { status: 400 });
  }
}

export async function PATCH(request: Request) {
  const driver = await currentDriver(request);
  if (!driver) return Response.json({ error: "Session expired." }, { status: 401 });
  try {
    const body = await request.json() as Record<string, unknown>;
    const action = String(body.action ?? "");
    if (action === "accept-offer") {
      if (!isAdult(driver.dateOfBirth)) return Response.json({ error: "Drivers must be at least 18 years old." }, { status: 403 });
      if (driver.identityVerificationStatus !== "verified") return Response.json({ error: "Your driver profile must be approved before you can reserve a route." }, { status: 403 });
      return acceptOffer(driver, Number(body.offerId));
    }
    if (action === "decline-offer") return declineOffer(driver.id, Number(body.offerId));
    if (action === "route-progress") return progressRoute(driver, Number(body.offerId), String(body.stage ?? ""));
    if (action === "cancel-route") return cancelRoute(driver, Number(body.offerId));
    if (action === "confirm-route") return confirmRoute(driver.id, Number(body.offerId));
    if (action === "reserve-browse-route") {
      if (!isAdult(driver.dateOfBirth)) return Response.json({ error: "Drivers must be at least 18 years old." }, { status: 403 });
      if (driver.identityVerificationStatus !== "verified") return Response.json({ error: "Your driver profile must be approved before you can reserve a route." }, { status: 403 });
      return reserveBrowseRoute(driver, Number(body.pickupId), Number(body.pantryId));
    }
    const id = Number(body.id);
    const status = String(body.status ?? "");
    if (!Number.isInteger(id) || !["active", "paused", "cancelled"].includes(status)) throw new Error("Choose a valid ride-request action.");
    const [record] = await getDb().update(driverRideRequests).set({
      status: status as "active" | "paused" | "cancelled",
      updatedAt: new Date(),
    }).where(and(eq(driverRideRequests.id, id), eq(driverRideRequests.driverId, driver.id))).returning();
    if (!record) return Response.json({ error: "Ride request not found." }, { status: 404 });
    return Response.json({ request: record });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Could not update this ride request." }, { status: 400 });
  }
}

async function reserveBrowseRoute(driver: typeof driverAccounts.$inferSelect, pickupId: number, pantryId: number) {
  const routes = await buildBrowseRoutes(driver.lastLatitude !== null && driver.lastLongitude !== null
    ? { latitude: driver.lastLatitude, longitude: driver.lastLongitude }
    : null);
  const candidate = routes.find((route) => route.pickupId === pickupId && route.pantryId === pantryId);
  if (!candidate) return Response.json({ error: "This route is no longer available." }, { status: 409 });
  const db = getDb();
  const [request] = await db.insert(driverRideRequests).values({
    driverId: driver.id,
    serviceDate: candidate.serviceDate,
    earliestStart: new Date(candidate.departureWindowStartsAt),
    latestFinish: new Date(new Date(candidate.estimatedPantryArrival).getTime() + 5 * 60_000),
    startZip: "",
    endZip: "",
    maximumExtraMinutes: null,
  }).returning();
  const [offer] = await db.insert(routeOffers).values({
    pickupOccurrenceId: candidate.pickupId,
    driverRequestId: request.id,
    driverId: driver.id,
    pantryId: candidate.pantryId,
    pantryServiceMode: candidate.pantryServiceMode as "staffed" | "unattended",
    rank: 1,
    score: candidate.score,
    estimatedBakeryArrival: new Date(candidate.estimatedBakeryArrival),
    estimatedPantryArrival: new Date(candidate.estimatedPantryArrival),
    departureWindowStartsAt: new Date(candidate.departureWindowStartsAt),
    departureWindowEndsAt: new Date(candidate.departureWindowEndsAt),
    status: "offered",
    offeredAt: new Date(),
    expiresAt: new Date(Date.now() + 5 * 60_000),
  }).returning();
  return acceptOffer(driver, offer.id);
}

async function buildBrowseRoutes(driverLocation: { latitude: number; longitude: number } | null) {
  const db = getDb();
  const now = new Date();
  const horizon = new Date(now.getTime() + 2 * 60 * 60_000);
  if (driverLocation) {
    const optimized = await requestOptimizedRoutes({
      earliestStart: now,
      latestFinish: horizon,
      loggedAt: now,
      searchUntil: horizon,
      startLocation: driverLocation,
    });
    // A successful optimizer response is authoritative, including an empty
    // result. The local calculation below only preserves continuity when the
    // external solver cannot be reached at all.
    if (optimized !== null) return optimizedBrowseRoutes(optimized);
  }
  const allowLocalFallback = process.env.NODE_ENV !== "production"
    && process.env.ALLOW_NON_GUROBI_DEVELOPMENT_FALLBACK === "true";
  if (!allowLocalFallback) return [];
  const [pickups, bakeryRows, pantryRows, accounts, pantryWindows, pantryConfirmations] = await Promise.all([
    db.select().from(bakeryPickupOccurrences).where(eq(bakeryPickupOccurrences.status, "confirmed")),
    db.select().from(bakeries).where(eq(bakeries.active, true)),
    db.select().from(pantries).where(eq(pantries.active, true)),
    db.select({ type: partnerAccounts.organizationType, id: partnerAccounts.organizationId }).from(partnerAccounts).where(eq(partnerAccounts.active, true)),
    db.select().from(availabilityWindows).where(and(
      eq(availabilityWindows.organizationType, "pantry"),
      eq(availabilityWindows.paused, false),
      gt(availabilityWindows.endsAt, now),
    )),
    db.select().from(inAppNotifications).where(and(
      eq(inAppNotifications.recipientType, "pantry"),
      eq(inAppNotifications.eventType, "pantry_window_confirmation"),
      isNotNull(inAppNotifications.acknowledgedAt),
    )),
  ]);
  const registeredBakeries = new Set(accounts.filter((item) => item.type === "bakery").map((item) => item.id));
  const registeredPantries = new Set(accounts.filter((item) => item.type === "pantry").map((item) => item.id));
  const candidates = pickups.flatMap((pickup) => {
    const bakery = bakeryRows.find((item) => item.id === pickup.bakeryId);
    if (!bakery || !registeredBakeries.has(bakery.id) || bakery.addressValidationStatus !== "validated" || bakery.latitude === null || bakery.longitude === null) return [];
    const driverMiles = driverLocation ? milesBetween(driverLocation.latitude, driverLocation.longitude, bakery.latitude, bakery.longitude) : 0;
    const driverMinutes = driverLocation ? Math.max(5, Math.ceil(driverMiles / 25 * 60)) : 15;
    const bakeryArrival = new Date(Math.max(pickup.pickupWindowStartsAt.getTime(), now.getTime() + driverMinutes * 60_000));
    if (bakeryArrival > pickup.pickupDeadline) return [];
    const departureStart = new Date(bakeryArrival.getTime() - driverMinutes * 60_000);
    if (departureStart > horizon) return [];
    const departureEnd = new Date(Math.min(
      pickup.pickupDeadline.getTime() - driverMinutes * 60_000,
      departureStart.getTime() + 30 * 60_000,
    ));
    return pantryRows.flatMap((pantry) => {
      if (!registeredPantries.has(pantry.id) || pantry.addressValidationStatus !== "validated" || pantry.latitude === null || pantry.longitude === null) return [];
      const routeMiles = milesBetween(bakery.latitude!, bakery.longitude!, pantry.latitude, pantry.longitude);
      const routeMinutes = Math.max(5, Math.ceil(routeMiles / 25 * 60));
      const pantryArrival = new Date(bakeryArrival.getTime() + (5 + routeMinutes) * 60_000);
      const finishAt = new Date(pantryArrival.getTime() + 5 * 60_000);
      const pantryServiceMode = confirmedPantryServiceModeAt(pantry, pantryArrival, pantryWindows, pantryConfirmations);
      if (!pantryServiceMode) return [];
      const priority = 1 / (1 + pantry.deliveriesSevenDays);
      const score = priority * 20 - driverMiles * 2.5 - routeMiles - Math.max(0, (departureStart.getTime() - now.getTime()) / 3_600_000);
      return [{
        id: `${pickup.id}:${pantry.id}`,
        pickupId: pickup.id,
        pantryId: pantry.id,
        serviceDate: pickup.serviceDate,
        bakeryName: bakery.name,
        pantryName: pantry.name,
        pantryServiceMode,
        departureWindowStartsAt: departureStart.toISOString(),
        departureWindowEndsAt: departureEnd.toISOString(),
        estimatedBakeryArrival: bakeryArrival.toISOString(),
        estimatedPantryArrival: pantryArrival.toISOString(),
        finishAt: finishAt.toISOString(),
        waitUntilDepartureMinutes: Math.max(0, (departureStart.getTime() - now.getTime()) / 60_000),
        facilityWaitMinutes: 0,
        requestedTimeDeviationMinutes: 0,
        withinPreferredWindow: finishAt <= horizon,
        distanceToBakeryMiles: Math.round(driverMiles * 10) / 10,
        routeMiles: Math.round(routeMiles * 10) / 10,
        score,
      }];
    });
  });
  const bestByPickup = new Map<number, typeof candidates[number]>();
  for (const candidate of candidates.sort((a, b) => b.score - a.score)) {
    if (!bestByPickup.has(candidate.pickupId)) bestByPickup.set(candidate.pickupId, candidate);
  }
  const liveRoutes = [...bestByPickup.values()].sort((a, b) => b.score - a.score);
  return liveRoutes.slice(0, 6);
}

function optimizedBrowseRoutes(routes: OptimizedRoute[]) {
  const bestByPickup = new Map<number, OptimizedRoute>();
  for (const route of routes) if (!bestByPickup.has(route.pickupId)) bestByPickup.set(route.pickupId, route);
  return [...bestByPickup.values()].slice(0, 6).map((route) => ({
    id: `${route.pickupId}:${route.pantryId}`,
    pickupId: route.pickupId,
    pantryId: route.pantryId,
    serviceDate: route.pickupAt.slice(0, 10),
    bakeryName: route.bakeryName,
    pantryName: route.pantryName,
    pantryServiceMode: route.pantryServiceMode,
    departureWindowStartsAt: route.departAt,
    departureWindowEndsAt: new Date(Math.min(
      new Date(route.pickupAt).getTime(),
      new Date(route.departAt).getTime() + 30 * 60_000,
    )).toISOString(),
    estimatedBakeryArrival: route.pickupAt,
    estimatedPantryArrival: route.pantryArrivalAt,
    finishAt: route.finishAt,
    waitUntilDepartureMinutes: route.waitUntilDepartureMinutes,
    facilityWaitMinutes: route.facilityWaitMinutes,
    requestedTimeDeviationMinutes: route.requestedTimeDeviationMinutes,
    withinPreferredWindow: route.withinPreferredWindow,
    distanceToBakeryMiles: Math.round(route.driveMinutes * 22 / 60 * 10) / 10,
    routeMiles: Math.round(route.driveMinutes * 22 / 60 * 10) / 10,
    driveMinutes: Math.round(route.driveMinutes),
    explanation: route.explanation,
    score: route.score,
  }));
}

async function offerOptimizedRoute(driverId: number, requestId: number, route: OptimizedRoute) {
  const db = getDb();
  const [existing] = await db.select().from(routeOffers).where(and(
    eq(routeOffers.driverRequestId, requestId),
    eq(routeOffers.pickupOccurrenceId, route.pickupId),
  )).limit(1);
  if (existing) return existing;
  const [offer] = await db.insert(routeOffers).values({
    pickupOccurrenceId: route.pickupId,
    driverRequestId: requestId,
    driverId,
    pantryId: route.pantryId,
    pantryServiceMode: route.pantryServiceMode,
    rank: 1,
    score: route.score,
    estimatedBakeryArrival: new Date(route.pickupAt),
    estimatedPantryArrival: new Date(route.pantryArrivalAt),
    departureWindowStartsAt: new Date(route.departAt),
    departureWindowEndsAt: new Date(Math.min(
      new Date(route.pickupAt).getTime(),
      new Date(route.departAt).getTime() + 30 * 60_000,
    )),
    status: "offered",
    offeredAt: new Date(),
    expiresAt: new Date(Date.now() + 5 * 60_000),
  }).returning();
  await db.insert(inAppNotifications).values({
    recipientType: "driver",
    recipientId: driverId,
    eventType: "route_offer",
    title: "A route matches your request",
    body: `Pick up from ${route.bakeryName} and deliver to ${route.pantryName}. This offer is held for five minutes.`,
    actionRequired: true,
    actionKey: `route-offer:${offer.id}`,
  });
  return offer;
}

function milesBetween(lat1: number, lon1: number, lat2: number, lon2: number) {
  const toRadians = (value: number) => value * Math.PI / 180;
  const latitudeDelta = toRadians(lat2 - lat1);
  const longitudeDelta = toRadians(lon2 - lon1);
  const a = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(longitudeDelta / 2) ** 2;
  return 3958.8 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function confirmRoute(driverId: number, offerId: number) {
  const now = new Date();
  const [confirmed] = await getDb().update(routeOffers).set({ driverConfirmedAt: now }).where(and(
    eq(routeOffers.id, offerId),
    eq(routeOffers.driverId, driverId),
    eq(routeOffers.status, "accepted"),
    eq(routeOffers.deliveryStage, "reserved"),
  )).returning();
  if (!confirmed) return Response.json({ error: "This route is no longer awaiting confirmation." }, { status: 409 });
  await getDb().insert(inAppNotifications).values({
    recipientType: "driver", recipientId: driverId, eventType: "route_reconfirmed",
    title: "Delivery confirmed", body: "Your reservation remains active. We’ll remind you when the recommended departure window approaches.",
  });
  return Response.json({ offer: confirmed });
}

export async function processDriverConfirmations(driver: typeof driverAccounts.$inferSelect) {
  const db = getDb();
  const now = new Date();
  const offers = await db.select().from(routeOffers).where(and(
    eq(routeOffers.driverId, driver.id),
    eq(routeOffers.status, "accepted"),
    eq(routeOffers.deliveryStage, "reserved"),
  ));
  for (const offer of offers) {
    if (!offer.driverConfirmationDueAt || !offer.driverConfirmationDeadlineAt || offer.driverConfirmedAt) continue;
    if (now >= offer.driverConfirmationDeadlineAt) {
      await cancelRoute(driver, offer.id, true);
      continue;
    }
    if (now >= offer.driverConfirmationDueAt && !offer.driverConfirmationRequestedAt) {
      const [requested] = await db.update(routeOffers).set({ driverConfirmationRequestedAt: now }).where(and(
        eq(routeOffers.id, offer.id), eq(routeOffers.status, "accepted"),
      )).returning();
      if (requested) await db.insert(inAppNotifications).values({
        recipientType: "driver", recipientId: driver.id, eventType: "route_confirmation_required",
        title: "Confirm your upcoming delivery",
        body: `Please confirm within 15 minutes to keep this reservation. Confirmation closes at ${offer.driverConfirmationDeadlineAt.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })}.`,
        actionRequired: true, actionKey: `confirm-route:${offer.id}`,
      });
    }
  }
}

async function cancelRoute(driver: typeof driverAccounts.$inferSelect, offerId: number, missedConfirmation = false) {
  const db = getDb();
  const [offer] = await db.select().from(routeOffers).where(and(
    eq(routeOffers.id, offerId),
    eq(routeOffers.driverId, driver.id),
    eq(routeOffers.status, "accepted"),
  )).limit(1);
  if (!offer) return Response.json({ error: "Active route not found." }, { status: 404 });
  if (["picked_up", "en_route_to_pantry", "arrived_at_pantry", "completed"].includes(offer.deliveryStage)) {
    return Response.json({ error: "This delivery can no longer be cancelled because the food has been picked up." }, { status: 409 });
  }

  const [pickup] = await db.select().from(bakeryPickupOccurrences)
    .where(eq(bakeryPickupOccurrences.id, offer.pickupOccurrenceId)).limit(1);
  if (!pickup) return Response.json({ error: "Pickup occurrence not found." }, { status: 404 });
  const [[bakery], [pantry]] = await Promise.all([
    db.select().from(bakeries).where(eq(bakeries.id, pickup.bakeryId)).limit(1),
    db.select().from(pantries).where(eq(pantries.id, offer.pantryId)).limit(1),
  ]);
  if (!bakery || !pantry) return Response.json({ error: "Route organizations are unavailable." }, { status: 409 });

  const now = new Date();
  const [cancelled] = await db.update(routeOffers).set({
    status: "cancelled",
    respondedAt: now,
  }).where(and(
    eq(routeOffers.id, offer.id),
    eq(routeOffers.status, "accepted"),
  )).returning();
  if (!cancelled) return Response.json({ error: "The route changed on another device. Refresh and try again." }, { status: 409 });

  await db.update(bakeryPickupOccurrences).set({
    status: isDemoInstitution(bakery) && pickup.pickupWindowStartsAt > now ? "scheduled" : "confirmed",
    updatedAt: now,
  }).where(and(
    eq(bakeryPickupOccurrences.id, pickup.id),
    eq(bakeryPickupOccurrences.status, "reserved"),
  ));
  await db.update(driverRideRequests).set({
    status: "active",
    updatedAt: now,
  }).where(and(
    eq(driverRideRequests.id, offer.driverRequestId),
    eq(driverRideRequests.status, "matched"),
  ));
  const [route] = await db.select().from(rescueRoutes).where(and(
    eq(rescueRoutes.bakeryName, bakery.name),
    eq(rescueRoutes.pantryName, pantry.name),
    eq(rescueRoutes.driverName, driver.displayName),
    eq(rescueRoutes.status, "reserved"),
  )).limit(1);
  if (route) await db.update(rescueRoutes).set({ status: "cancelled" }).where(eq(rescueRoutes.id, route.id));

  await Promise.all([
    replaceOperationalNotification(
    {
      recipientType: "bakery", recipientId: bakery.id, eventType: "driver_cancelled_route",
      threadKey: `pickup:${pickup.id}`,
      title: missedConfirmation ? "Driver did not reconfirm" : "Driver cancelled the pickup",
      body: `${driver.displayName} ${missedConfirmation ? "did not reconfirm this delivery in time" : "cancelled this delivery"}. The pickup is available for future driver searches again.`,
    }),
    replaceOperationalNotification(
    {
      recipientType: "pantry", recipientId: pantry.id, eventType: "driver_cancelled_route",
      threadKey: `pickup:${pickup.id}`,
      title: "Planned delivery cancelled",
      body: `${driver.displayName} ${missedConfirmation ? "did not reconfirm" : "cancelled"} the planned delivery from ${bakery.name}. A future match may select a different pantry.`,
    }),
    db.insert(inAppNotifications).values(
    {
      recipientType: "driver", recipientId: driver.id, eventType: "route_cancelled",
      title: missedConfirmation ? "Reservation expired" : "Delivery cancelled",
      body: `${missedConfirmation ? "You did not reconfirm within 15 minutes. " : ""}The pickup from ${bakery.name} has returned to the available pickup pool.`,
    }),
  ]);
  return Response.json({ offer: cancelled });
}

async function progressRoute(driver: typeof driverAccounts.$inferSelect, offerId: number, nextStage: string) {
  const db = getDb();
  const [offer] = await db.select().from(routeOffers).where(and(
    eq(routeOffers.id, offerId),
    eq(routeOffers.driverId, driver.id),
    eq(routeOffers.status, "accepted"),
  )).limit(1);
  if (!offer) return Response.json({ error: "Active route not found." }, { status: 404 });
  const transitions: Record<string, string[]> = {
    reserved: ["en_route_to_bakery"],
    en_route_to_bakery: ["arrived_at_bakery"],
    arrived_at_bakery: ["picked_up"],
    picked_up: ["arrived_at_pantry"],
    en_route_to_pantry: ["arrived_at_pantry"],
    arrived_at_pantry: ["completed"],
  };
  if (!transitions[offer.deliveryStage]?.includes(nextStage)) {
    return Response.json({ error: "That route update is not available at this stage." }, { status: 409 });
  }
  if (nextStage === "completed" && offer.pantryServiceMode === "unattended" && !offer.deliveryProofUrl) {
    return Response.json({ error: "Take and upload a drop-off photo before completing this unattended delivery." }, { status: 409 });
  }
  const now = new Date();
  const timestamps = {
    ...(nextStage === "arrived_at_bakery" ? { arrivedAtBakeryAt: now } : {}),
    ...(nextStage === "picked_up" ? {
      pickedUpAt: now,
      // A bakery handoff can only be confirmed after the driver records pickup.
      // Clear any confirmation that an older client may have submitted at arrival.
      bakeryHandoffConfirmedAt: null,
      bakeryHandoffDisputedAt: null,
    } : {}),
    ...(nextStage === "arrived_at_pantry" ? { arrivedAtPantryAt: now } : {}),
    ...(nextStage === "completed" ? { completedAt: now } : {}),
  };
  const [updated] = await db.update(routeOffers).set({
    deliveryStage: nextStage as "en_route_to_bakery" | "arrived_at_bakery" | "picked_up" | "arrived_at_pantry" | "completed",
    ...timestamps,
  }).where(and(
    eq(routeOffers.id, offer.id),
    eq(routeOffers.deliveryStage, offer.deliveryStage),
  )).returning();
  if (!updated) return Response.json({ error: "The route changed on another device. Refresh and try again." }, { status: 409 });

  const [pickup] = await db.select().from(bakeryPickupOccurrences).where(eq(bakeryPickupOccurrences.id, offer.pickupOccurrenceId)).limit(1);
  const [[bakery], [pantry]] = await Promise.all([
    db.select().from(bakeries).where(eq(bakeries.id, pickup.bakeryId)).limit(1),
    db.select().from(pantries).where(eq(pantries.id, offer.pantryId)).limit(1),
  ]);
  if (bakery && pantry) {
    // Partner workspaces read the lightweight route record. Mark it ongoing at
    // the same moment the driver starts traveling, not only after pickup.
    if (nextStage === "en_route_to_bakery") {
      const [activeRoute] = await db.select().from(rescueRoutes).where(and(
        eq(rescueRoutes.bakeryName, bakery.name),
        eq(rescueRoutes.pantryName, pantry.name),
        eq(rescueRoutes.driverName, driver.displayName),
        eq(rescueRoutes.status, "reserved"),
      )).limit(1);
      if (activeRoute) await db.update(rescueRoutes).set({ status: "ongoing" }).where(eq(rescueRoutes.id, activeRoute.id));
    }
    let pantryEta = offer.estimatedPantryArrival;
    if (nextStage === "picked_up" && bakery.latitude !== null && bakery.longitude !== null && pantry.latitude !== null && pantry.longitude !== null) {
      const trafficMinutes = await trafficAwareDriveMinutes(
        { latitude: bakery.latitude, longitude: bakery.longitude },
        { latitude: pantry.latitude, longitude: pantry.longitude },
      );
      const fallbackMiles = milesBetween(bakery.latitude, bakery.longitude, pantry.latitude, pantry.longitude);
      const driveMinutes = trafficMinutes ?? Math.max(5, Math.ceil(fallbackMiles / 25 * 60));
      pantryEta = new Date(now.getTime() + driveMinutes * 60_000);
      await db.update(routeOffers).set({ estimatedPantryArrival: pantryEta }).where(eq(routeOffers.id, offer.id));
      const [activeRoute] = await db.select().from(rescueRoutes).where(and(
        eq(rescueRoutes.bakeryName, bakery.name),
        eq(rescueRoutes.pantryName, pantry.name),
        eq(rescueRoutes.driverName, driver.displayName),
        inArray(rescueRoutes.status, ["reserved", "ongoing"]),
      )).limit(1);
      if (activeRoute) await db.update(rescueRoutes).set({ scheduledArrival: pantryEta.toISOString(), status: "ongoing" }).where(eq(rescueRoutes.id, activeRoute.id));
    }
    if (nextStage === "en_route_to_bakery") {
      await Promise.all([
        replaceOperationalNotification({
          recipientType: "bakery", recipientId: bakery.id,
          eventType: offer.pickupReadyAt ? "pickup_ready_driver_en_route" : "driver_began_delivery",
          threadKey: `pickup:${pickup.id}`,
          title: offer.pickupReadyAt ? "Food is ready and the driver is on the way" : "Driver is on the way — prepare the pickup",
          body: offer.pickupReadyAt
            ? `The food is ready, and ${driver.displayName} is traveling to ${bakery.name}. Current estimated bakery arrival: ${offer.estimatedBakeryArrival.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })}.`
            : `${driver.displayName} is traveling to ${bakery.name}. Current estimated bakery arrival: ${offer.estimatedBakeryArrival.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })}. Prepare the food for pickup and confirm when it is ready.`,
          actionRequired: !offer.pickupReadyAt,
          actionKey: offer.pickupReadyAt ? "" : `pickup-ready:${offer.id}`,
        }),
        replaceOperationalNotification({
          recipientType: "pantry", recipientId: pantry.id, eventType: "driver_began_delivery",
          threadKey: `pickup:${pickup.id}`,
          title: "Delivery has begun",
          body: `${driver.displayName} is traveling to ${bakery.name} to collect the food planned for ${pantry.name}. Current estimated pantry arrival: ${offer.estimatedPantryArrival.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })}.`,
        }),
      ]);
    } else if (nextStage === "arrived_at_bakery") {
      await replaceOperationalNotification({
        recipientType: "bakery", recipientId: bakery.id, eventType: "driver_arrived_at_bakery",
        threadKey: `pickup:${pickup.id}`,
        title: "Driver has arrived",
        body: `${driver.displayName} has arrived at ${bakery.name} for the pickup. The bakery will be asked to confirm the handoff after the driver records that the food was picked up.`,
        actionRequired: false,
        actionKey: "",
      });
    } else if (nextStage === "picked_up") {
      await db.update(bakeryPickupOccurrences).set({
        status: "fulfilled",
        updatedAt: now,
      }).where(and(
        eq(bakeryPickupOccurrences.id, pickup.id),
        eq(bakeryPickupOccurrences.status, "reserved"),
      ));
      await Promise.all([
        replaceOperationalNotification({
          recipientType: "bakery", recipientId: bakery.id, eventType: "driver_picked_up",
          threadKey: `pickup:${pickup.id}`,
          title: "Driver marked the food picked up", body: `${driver.displayName} is now taking the food to ${pantry.name}, with an estimated arrival of ${pantryEta.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })}. Please confirm the bakery handoff when convenient.`,
          actionRequired: true,
          actionKey: `confirm-handoff:${offer.id}:${offer.arrivedAtBakeryAt?.getTime() ?? now.getTime()}`,
        }),
        replaceOperationalNotification({
          recipientType: "pantry", recipientId: pantry.id, eventType: "delivery_en_route",
          threadKey: `pickup:${pickup.id}`,
          title: "Your delivery is on the way",
          body: `${driver.displayName} picked up food from ${bakery.name}. Traffic-aware estimated arrival: ${pantryEta.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })}.`,
        }),
      ]);
    } else if (nextStage === "arrived_at_pantry") {
      await replaceOperationalNotification({
        recipientType: "pantry", recipientId: pantry.id, eventType: "driver_arrived_at_pantry",
        threadKey: `pickup:${pickup.id}`,
        title: offer.pantryServiceMode === "unattended" ? "Driver reached the unattended drop-off" : "Driver has arrived at your pantry",
        body: offer.pantryServiceMode === "unattended"
          ? `The driver reached the unattended drop-off with food from ${bakery.name}. No response is required yet; the driver must submit a drop-off photo to complete the delivery.`
          : `The driver has arrived with food from ${bakery.name}. No confirmation is required yet. You will be asked to confirm after the driver marks the food dropped off.`,
        actionRequired: false,
        actionKey: "",
      });
    } else if (nextStage === "completed") {
      const [route] = await db.select().from(rescueRoutes).where(and(
        eq(rescueRoutes.bakeryName, bakery.name),
        eq(rescueRoutes.pantryName, pantry.name),
        eq(rescueRoutes.driverName, driver.displayName),
        inArray(rescueRoutes.status, ["reserved", "ongoing"]),
      )).limit(1);
      if (route) await db.update(rescueRoutes).set({
        status: "completed",
        deliveryProofUrl: offer.deliveryProofUrl,
        deliveryProofPathname: offer.deliveryProofPathname,
      }).where(eq(rescueRoutes.id, route.id));
      await db.update(inAppNotifications).set({
        readAt: now,
        acknowledgedAt: now,
        actionRequired: false,
      }).where(and(
        eq(inAppNotifications.recipientType, "driver"),
        eq(inAppNotifications.recipientId, driver.id),
        inArray(inAppNotifications.eventType, [
          "route_reserved",
          "route_reconfirmed",
          "departure_window_soon",
          "departure_window_open",
          "departure_window_closing",
          "departure_window_ended",
        ]),
      ));
      await Promise.all([
        replaceOperationalNotification({
          recipientType: "bakery",
          recipientId: bakery.id,
          eventType: "delivery_completed",
          threadKey: `pickup:${pickup.id}`,
          title: "Delivery completed",
          body: `${driver.displayName} completed the delivery from ${bakery.name} to ${pantry.name}.`,
        }),
        replaceOperationalNotification({
          recipientType: "pantry",
          recipientId: pantry.id,
          eventType: offer.pantryServiceMode === "unattended" ? "unattended_delivery_completed" : "delivery_confirmation_required",
          threadKey: `pickup:${pickup.id}`,
          title: offer.pantryServiceMode === "unattended"
            ? "Confirm the unattended delivery"
            : "Confirm the food was dropped off",
          body: offer.pantryServiceMode === "unattended"
            ? `The driver completed the delivery from ${bakery.name} and submitted a drop-off photo. The delivery now appears as completed for all parties. Please confirm that the food was present whenever someone is next available to check.`
            : `The driver marked the food from ${bakery.name} as dropped off and completed the delivery. It now appears as completed for all parties. Please confirm that your pantry received the food.`,
          actionRequired: true,
          actionKey: `confirm-delivery:${offer.id}`,
        }),
      ]);
    }
  }
  return Response.json({ offer: updated });
}

async function acceptOffer(driver: typeof driverAccounts.$inferSelect, offerId: number) {
  const db = getDb();
  const [offer] = await db.select().from(routeOffers).where(and(
    eq(routeOffers.id, offerId),
    eq(routeOffers.driverId, driver.id),
    eq(routeOffers.status, "offered"),
  )).limit(1);
  if (!offer || !offer.expiresAt || offer.expiresAt <= new Date()) return Response.json({ error: "This route offer is no longer available." }, { status: 409 });
  const [scheduledPickup] = await db.select().from(bakeryPickupOccurrences)
    .where(eq(bakeryPickupOccurrences.id, offer.pickupOccurrenceId)).limit(1);
  if (!scheduledPickup) return Response.json({ error: "Pickup occurrence not found." }, { status: 409 });
  const [bakery] = await db.select().from(bakeries).where(eq(bakeries.id, scheduledPickup.bakeryId)).limit(1);
  if (!bakery) return Response.json({ error: "Bakery is unavailable." }, { status: 409 });
  const [pickup] = await db.update(bakeryPickupOccurrences).set({
    status: "reserved",
    updatedAt: new Date(),
  }).where(and(
    eq(bakeryPickupOccurrences.id, offer.pickupOccurrenceId),
    isDemoInstitution(bakery)
      ? inArray(bakeryPickupOccurrences.status, ["confirmed", "scheduled"])
      : eq(bakeryPickupOccurrences.status, "confirmed"),
  )).returning();
  if (!pickup) return Response.json({ error: "Another driver has already reserved this pickup." }, { status: 409 });

  const [pantry] = await db.select().from(pantries).where(eq(pantries.id, offer.pantryId)).limit(1);
  if (!pantry) return Response.json({ error: "Pantry is unavailable." }, { status: 409 });
  await db.update(routeOffers).set({ status: "withdrawn", respondedAt: new Date() }).where(and(
    eq(routeOffers.pickupOccurrenceId, pickup.id),
    ne(routeOffers.id, offer.id),
  ));
  const confirmationDueAt = new Date(offer.estimatedBakeryArrival.getTime() - 60 * 60_000);
  const advanceReservation = confirmationDueAt > new Date();
  const [accepted] = await db.update(routeOffers).set({
    status: "accepted",
    respondedAt: new Date(),
    driverConfirmationDueAt: advanceReservation ? confirmationDueAt : null,
    driverConfirmationDeadlineAt: advanceReservation ? new Date(confirmationDueAt.getTime() + 15 * 60_000) : null,
    driverConfirmedAt: advanceReservation ? null : new Date(),
  }).where(eq(routeOffers.id, offer.id)).returning();
  await db.update(driverRideRequests).set({ status: "matched", updatedAt: new Date() }).where(eq(driverRideRequests.id, offer.driverRequestId));
  const eta = offer.estimatedBakeryArrival.toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  const pantryEta = offer.estimatedPantryArrival.toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
  const [route] = await db.insert(rescueRoutes).values({
    bakeryName: bakery.name,
    pantryName: pantry.name,
    driverName: driver.displayName,
    scheduledArrival: offer.estimatedPantryArrival.toISOString(),
    status: "reserved",
  }).returning();
  await Promise.all([
    replaceOperationalNotification({
      recipientType: "bakery", recipientId: bakery.id, eventType: "pickup_reserved",
      threadKey: `pickup:${pickup.id}`,
      title: "A driver reserved this pickup",
      body: `${driver.displayName} is expected at approximately ${eta}. Food from ${bakery.name} will be delivered to ${pantry.name}.`,
      actionRequired: false,
    }),
    replaceOperationalNotification({
      recipientType: "pantry", recipientId: pantry.id, eventType: "delivery_reserved",
      threadKey: `pickup:${pickup.id}`,
      title: "An incoming delivery was reserved",
      body: `${driver.displayName} will bring food from ${bakery.name}. Current estimated arrival: ${pantryEta}.`,
      actionRequired: false,
    }),
    db.insert(inAppNotifications).values({
      recipientType: "driver", recipientId: driver.id, eventType: "route_reserved",
      title: "Route reserved",
      body: `Pick up from ${bakery.name} around ${eta}, then deliver to ${pantry.name} around ${pantryEta}.`,
      actionRequired: false, actionKey: "",
    }),
    db.update(inAppNotifications).set({
      readAt: new Date(),
      acknowledgedAt: new Date(),
    }).where(and(
      eq(inAppNotifications.recipientType, "driver"),
      eq(inAppNotifications.recipientId, driver.id),
      eq(inAppNotifications.actionKey, `route-offer:${offer.id}`),
    )),
  ]);
  return Response.json({ offer: accepted, route });
}

async function declineOffer(driverId: number, offerId: number) {
  const db = getDb();
  const [offer] = await db.update(routeOffers).set({ status: "declined", respondedAt: new Date() }).where(and(
    eq(routeOffers.id, offerId),
    eq(routeOffers.driverId, driverId),
    eq(routeOffers.status, "offered"),
  )).returning();
  if (!offer) return Response.json({ error: "Route offer not found." }, { status: 404 });
  await db.update(inAppNotifications).set({
    readAt: new Date(),
    acknowledgedAt: new Date(),
  }).where(and(
    eq(inAppNotifications.recipientType, "driver"),
    eq(inAppNotifications.recipientId, driverId),
    eq(inAppNotifications.actionKey, `route-offer:${offer.id}`),
  ));
  await promoteNextOffer(offer.pickupOccurrenceId);
  return Response.json({ offer });
}

async function expireAndAdvanceOffers() {
  const db = getDb();
  const offered = await db.select().from(routeOffers).where(eq(routeOffers.status, "offered"));
  for (const offer of offered) {
    if (offer.expiresAt && offer.expiresAt <= new Date()) {
      await db.update(routeOffers).set({ status: "expired", respondedAt: new Date() }).where(eq(routeOffers.id, offer.id));
      await promoteNextOffer(offer.pickupOccurrenceId);
    }
  }
}

async function promoteNextOffer(pickupOccurrenceId: number) {
  const db = getDb();
  const queued = await db.select().from(routeOffers).where(and(
    eq(routeOffers.pickupOccurrenceId, pickupOccurrenceId),
    eq(routeOffers.status, "queued"),
  ));
  const next = queued.sort((a, b) => a.rank - b.rank)[0];
  if (!next) return;
  const [offer] = await db.update(routeOffers).set({
    status: "offered", offeredAt: new Date(), expiresAt: new Date(Date.now() + 5 * 60_000),
  }).where(and(eq(routeOffers.id, next.id), eq(routeOffers.status, "queued"))).returning();
  if (!offer) return;
  await db.insert(inAppNotifications).values({
    recipientType: "driver", recipientId: offer.driverId, eventType: "route_offer",
    title: "A route matches your request",
    body: "A confirmed bakery pickup matches your saved ride request. This offer is held for five minutes.",
    actionRequired: true, actionKey: `route-offer:${offer.id}`,
  });
}

function validDate(value: unknown) {
  const date = String(value ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Choose a valid service date.");
  return date;
}
function validDateTime(value: unknown, label: string) {
  const date = new Date(String(value ?? ""));
  if (!Number.isFinite(date.getTime())) throw new Error(`${label} is required.`);
  return date;
}
function optionalZip(value: unknown, label: string) {
  const zip = String(value ?? "").trim();
  if (zip && !/^\d{5}$/.test(zip)) throw new Error(`${label} must contain five digits.`);
  return zip;
}
