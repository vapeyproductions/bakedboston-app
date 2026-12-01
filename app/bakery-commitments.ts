import { and, asc, eq, gt, inArray, lte } from "drizzle-orm";
import { getDb } from "../db";
import { bakeries, bakeryPickupOccurrences, scheduleExceptions } from "../db/schema";
import { isDemoInstitution } from "./demo-mode";
import { replaceOperationalNotification } from "./operational-notifications";

export function firstCommitmentReminder(bakery: typeof bakeries.$inferSelect, serviceDate: string, pickupStartsAt: Date) {
  try {
    const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(`${serviceDate}T12:00:00Z`).getUTCDay()];
    const opens = JSON.parse(bakery.businessOpenTime) as Record<string, string>;
    const ready = JSON.parse(bakery.readyTime) as Record<string, string>;
    const [openHour, openMinute] = opens[day].split(":").map(Number);
    const [readyHour, readyMinute] = ready[day].split(":").map(Number);
    const minutesFromOpeningToPickup = readyHour * 60 + readyMinute - (openHour * 60 + openMinute);
    return new Date(pickupStartsAt.getTime() - minutesFromOpeningToPickup * 60_000);
  } catch {
    return new Date(pickupStartsAt.getTime() - 4 * 60 * 60_000);
  }
}

export function nextCommitmentReminder(pickupStartsAt: Date, from = new Date()) {
  const minutesUntilPickup = (pickupStartsAt.getTime() - from.getTime()) / 60_000;
  const nextThreshold = nextThresholdBelow(minutesUntilPickup);
  return nextThreshold === null
    ? pickupStartsAt
    : new Date(pickupStartsAt.getTime() - nextThreshold * 60_000);
}

export function firstSpontaneousCommitmentReminder(pickupStartsAt: Date, createdAt = new Date()) {
  const minutesUntilPickup = (pickupStartsAt.getTime() - createdAt.getTime()) / 60_000;
  const threshold = thresholdAtOrBelow(minutesUntilPickup);
  return threshold === null
    ? createdAt
    : new Date(pickupStartsAt.getTime() - threshold * 60_000);
}

export async function processBakeryCommitmentReminders() {
  const db = getDb();
  const now = new Date();
  await materializeTodayPickupOccurrences(now);
  const occurrences = await db.select().from(bakeryPickupOccurrences).where(
    gt(bakeryPickupOccurrences.pickupDeadline, now),
  ).orderBy(asc(bakeryPickupOccurrences.pickupWindowStartsAt));
  const bakeriesWithEarlierWindow = new Set<number>();
  for (const occurrence of occurrences) {
    if (occurrence.status === "cancelled") continue;
    if (bakeriesWithEarlierWindow.has(occurrence.bakeryId)) continue;
    bakeriesWithEarlierWindow.add(occurrence.bakeryId);
    // Any earlier, still-open window — including one whose food was already
    // collected — keeps later windows out of the confirmation flow until its
    // scheduled end time. A pickup being fulfilled must not prompt the bakery
    // to make a decision about the next window early.
    if (!["awaiting_confirmation", "decision_deferred"].includes(occurrence.status)) continue;
    if (occurrence.pickupWindowStartsAt <= now) continue;
    const [bakery] = await db.select().from(bakeries).where(eq(bakeries.id, occurrence.bakeryId)).limit(1);
    if (!bakery) continue;
    const due = occurrence.commitmentReminderDueAt ?? firstCommitmentReminder(bakery, occurrence.serviceDate, occurrence.pickupWindowStartsAt);
    if (due > now) {
      if (!occurrence.commitmentReminderDueAt) await db.update(bakeryPickupOccurrences)
        .set({ commitmentReminderDueAt: due })
        .where(eq(bakeryPickupOccurrences.id, occurrence.id));
      continue;
    }
    const nextDue = nextCommitmentReminder(occurrence.pickupWindowStartsAt, now);
    const reminderMinutes = Math.max(1, Math.round((nextDue.getTime() - now.getTime()) / 60_000));
    const reminderInterval = reminderMinutes === 60 ? "one hour" : `${reminderMinutes} minutes`;
    const [advanced] = await db.update(bakeryPickupOccurrences)
      .set({ commitmentReminderDueAt: nextDue, updatedAt: now })
      .where(and(
        eq(bakeryPickupOccurrences.id, occurrence.id),
        inArray(bakeryPickupOccurrences.status, ["awaiting_confirmation", "decision_deferred"]),
        lte(bakeryPickupOccurrences.pickupWindowStartsAt, occurrence.pickupDeadline),
      )).returning({ id: bakeryPickupOccurrences.id });
    if (!advanced) continue;
    await replaceOperationalNotification({
      recipientType: "bakery",
      recipientId: bakery.id,
      eventType: "pickup_commitment_reminder",
      threadKey: `pickup:${occurrence.id}`,
      title: `Confirm food availability for ${pickupWindowLabel(occurrence.pickupWindowStartsAt, occurrence.pickupDeadline)}`,
      body: `This confirmation applies to the ${pickupWindowLabel(occurrence.pickupWindowStartsAt, occurrence.pickupDeadline)} pickup window. Choose “Don’t know yet” to be reminded again in ${reminderInterval}.`,
    });
  }
}

/**
 * Seed a scheduled pickup from a demo bakery's published recurring hours.
 * The record remains only a projection until its service date, at which point
 * the demo automation marks it confirmed. Real bakery records never use this
 * path and still require their normal day-of confirmation.
 */
export async function materializeDemoPickupOccurrences(serviceDate: string, now = new Date()) {
  if (serviceDate < easternDate(now)) return;
  await materializePickupOccurrencesForDate(serviceDate, now, true);
}

function pickupWindowLabel(startsAt: Date, endsAt: Date) {
  const format = (value: Date) => value.toLocaleTimeString("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
  });
  return `${format(startsAt)}–${format(endsAt)}`;
}

function thresholdAtOrBelow(minutesUntilPickup: number) {
  if (minutesUntilPickup >= 60) return Math.floor(minutesUntilPickup / 60) * 60;
  return [50, 40, 30, 20, 15, 10, 5].find((threshold) => threshold <= minutesUntilPickup + 0.1) ?? null;
}

function nextThresholdBelow(minutesUntilPickup: number) {
  if (minutesUntilPickup > 60) return Math.max(60, (Math.ceil(minutesUntilPickup / 60) - 1) * 60);
  return [50, 40, 30, 20, 15, 10, 5].find((threshold) => threshold < minutesUntilPickup - 0.1) ?? null;
}

async function materializeTodayPickupOccurrences(now: Date) {
  await materializePickupOccurrencesForDate(easternDate(now), now, false);
}

async function materializePickupOccurrencesForDate(serviceDate: string, now: Date, demoOnly: boolean) {
  const db = getDb();
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(`${serviceDate}T12:00:00Z`).getUTCDay()];
  const serviceIsToday = serviceDate === easternDate(now);
  const [bakeryRows, exceptions] = await Promise.all([
    db.select().from(bakeries).where(eq(bakeries.active, true)),
    db.select().from(scheduleExceptions).where(and(
      eq(scheduleExceptions.organizationType, "bakery"),
      eq(scheduleExceptions.exceptionDate, serviceDate),
    )),
  ]);
  const cancelled = new Set(exceptions.map((exception) => exception.organizationId));
  for (const bakery of bakeryRows) {
    const demo = isDemoInstitution(bakery);
    if (demoOnly && !demo) continue;
    if (cancelled.has(bakery.id)) continue;
    try {
      const ready = JSON.parse(bakery.readyTime) as Record<string, string>;
      const deadlines = JSON.parse(bakery.arrivalDeadline) as Record<string, string>;
      if (!ready[day] || !deadlines[day]) continue;
      const pickupWindowStartsAt = easternDateTime(serviceDate, ready[day]);
      const pickupDeadline = easternDateTime(serviceDate, deadlines[day]);
      if (pickupDeadline <= now) continue;
      const autoConfirm = demo && serviceIsToday;
      const [created] = await db.insert(bakeryPickupOccurrences).values({
        bakeryId: bakery.id,
        serviceDate,
        pickupWindowStartsAt,
        pickupDeadline,
        ...(demo
          ? { status: autoConfirm ? "confirmed" as const : "scheduled" as const, confirmedAt: autoConfirm ? now : null }
          : { commitmentReminderDueAt: firstCommitmentReminder(bakery, serviceDate, pickupWindowStartsAt) }),
      }).onConflictDoNothing().returning({ id: bakeryPickupOccurrences.id });
      let automaticConfirmationCreated = Boolean(created && autoConfirm);
      if (autoConfirm) {
        const [confirmed] = await db.update(bakeryPickupOccurrences).set({
          status: "confirmed",
          confirmedAt: now,
          updatedAt: now,
        }).where(and(
          eq(bakeryPickupOccurrences.bakeryId, bakery.id),
          eq(bakeryPickupOccurrences.pickupWindowStartsAt, pickupWindowStartsAt),
          inArray(bakeryPickupOccurrences.status, ["scheduled", "awaiting_confirmation", "decision_deferred"]),
        )).returning({ id: bakeryPickupOccurrences.id });
        automaticConfirmationCreated ||= Boolean(confirmed);
      }
      if (automaticConfirmationCreated) {
        await replaceOperationalNotification({
          recipientType: "bakery",
          recipientId: bakery.id,
          eventType: "demo_pickup_auto_confirmed",
          threadKey: `pickup:${created?.id ?? `${bakery.id}:${serviceDate}`}`,
          title: "Demo pickup automatically confirmed",
          body: "BakedBoston confirmed this demo pickup from its saved schedule for today.",
          actionRequired: false,
          actionKey: "",
        });
      }
    } catch {
      continue;
    }
  }
}

function easternDate(value: Date) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(value);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

function easternDateTime(date: string, time: string) {
  const noon = new Date(`${date}T12:00:00Z`);
  const offsetName = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", timeZoneName: "shortOffset",
  }).formatToParts(noon).find((part) => part.type === "timeZoneName")?.value ?? "GMT-5";
  const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(offsetName);
  const sign = match?.[1] === "+" ? "+" : "-";
  const hour = String(Number(match?.[2] ?? 5)).padStart(2, "0");
  const minute = String(Number(match?.[3] ?? 0)).padStart(2, "0");
  return new Date(`${date}T${time}:00${sign}${hour}:${minute}`);
}
