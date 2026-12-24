import { cleanup, render, screen } from "@testing-library/react";
import { NextIntlClientProvider, useFormatter } from "next-intl";
import { afterEach, expect, it, vi } from "vitest";
import { UserTimeZoneProvider } from "@/components/timezone/UserTimeZoneProvider";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/auth/timezone-actions", () => ({
  syncDetectedTimeZone: vi.fn().mockResolvedValue(false),
}));

afterEach(cleanup);

function Time() {
  const format = useFormatter();
  return format.dateTime(new Date("2026-01-01T16:30:00Z"), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
}

it("formats client dates in the user's time zone, not the server's", () => {
  render(
    <NextIntlClientProvider locale="en" messages={{}} timeZone="UTC">
      <UserTimeZoneProvider
        detectedTimeZone="Europe/London"
        timeZoneOverride="Asia/Tokyo"
      >
        <Time />
      </UserTimeZoneProvider>
    </NextIntlClientProvider>,
  );

  expect(screen.getByText("01/02, 01:30")).toBeTruthy();
});
