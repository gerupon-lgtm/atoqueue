// 内閣府「国民の祝日」公表分（2026-12-26 照合、2027年まで掲載）。
// https://www8.cao.go.jp/chosei/shukujitsu/gaiyou.html
export const HOLIDAYS_THROUGH = "2027-12-31";
const HOLIDAYS = new Set(
  [
    "2026:01-01 01-12 02-11 02-23 03-20 04-29 05-03 05-04 05-05 05-06 07-20 08-11 09-21 09-22 09-23 10-12 11-03 11-23",
    "2027:01-01 01-11 02-11 02-23 03-21 03-22 04-29 05-03 05-04 05-05 07-19 08-11 09-20 09-23 10-11 11-03 11-23",
  ].flatMap((line) => {
    const [year, list] = line.split(":") as [string, string];
    return list.split(" ").map((day) => `${year}-${day}`);
  }),
);
const DAY = 86_400_000;

export const addDays = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY)
    .toISOString()
    .slice(0, 10);

/** Months are counted from year 0 so that no step depends on a clamped day. */
export const monthIndex = (month: string): number =>
  Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
export const monthAt = (index: number): string =>
  `${String(Math.floor(index / 12)).padStart(4, "0")}-${String((index % 12) + 1).padStart(2, "0")}`;

export function dayInMonth(month: string, day: number | "last"): string {
  const last = new Date(
    Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0),
  ).getUTCDate();
  return `${month}-${String(day === "last" ? last : Math.min(day, last)).padStart(2, "0")}`;
}

/** After HOLIDAYS_THROUGH only weekends are known. */
export function isBusinessDay(date: string): boolean {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return weekday !== 0 && weekday !== 6 && !HOLIDAYS.has(date);
}

export function shiftDate(
  date: string,
  shift: "none" | "before" | "after",
): string {
  let shifted = date;
  while (shift !== "none" && !isBusinessDay(shifted))
    shifted = addDays(shifted, shift === "before" ? -1 : 1);
  return shifted;
}

/** Japan has no daylight saving time: 09:00 is always 00:00 UTC. */
export const instant = (date: string, time: string): number =>
  Date.parse(`${date}T${time}:00+09:00`);
