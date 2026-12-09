const TIME_ZONE = "Africa/Douala";

function localDateParts(value: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(value);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: read("year"), month: read("month"), day: read("day") };
}

/** 15 business days from delivery, skipping weekends, as stated in the return policy. */
export function returnWindowClosesAt(deliveredAt: Date): Date {
  const { year, month, day } = localDateParts(deliveredAt);
  const cursor = new Date(Date.UTC(year, month - 1, day));
  let businessDays = 0;
  while (businessDays < 15) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const weekday = cursor.getUTCDay();
    if (weekday !== 0 && weekday !== 6) businessDays += 1;
  }
  // Douala is UTC+1. Close at the end of the final local business day.
  return new Date(Date.UTC(
    cursor.getUTCFullYear(),
    cursor.getUTCMonth(),
    cursor.getUTCDate(),
    22,
    59,
    59,
    999,
  ));
}

export function sellerPayoutEligibleAt(deliveredAt: Date): Date {
  return new Date(returnWindowClosesAt(deliveredAt).getTime() + 1);
}

export function isInsideReturnWindow(deliveredAt: Date, now = new Date()): boolean {
  return now.getTime() <= returnWindowClosesAt(deliveredAt).getTime();
}
