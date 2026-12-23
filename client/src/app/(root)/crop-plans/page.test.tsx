import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const wallet = vi.hoisted(() => ({
  address: "GFARMERWALLET123" as string | null,
  authenticated: true,
}));
vi.mock("@/hooks/useWallet", () => ({ useWallet: () => wallet }));

const profileState = vi.hoisted(() => ({
  profile: { role: "farmer" } as { role: string } | null,
  isLoaded: true,
  error: null as string | null,
}));
vi.mock("@/context/ProfileContext", () => ({ useProfile: () => profileState }));

const { apiRequest } = vi.hoisted(() => ({ apiRequest: vi.fn() }));
vi.mock("@/lib/apiHelper", () => ({
  apiRequest,
  isApiRequestError: () => false,
}));

import CropPlansPage, { validateCropPlanNumericFields } from "./page";

function fillRequiredPlanFields() {
  fireEvent.change(screen.getByLabelText(/Crop Name/i), { target: { value: "Maize" } });
  fireEvent.change(screen.getByLabelText(/Planted Date/i), { target: { value: "2026-04-01" } });
  fireEvent.change(screen.getByLabelText(/Harvest Start/i), { target: { value: "2026-08-01" } });
  fireEvent.change(screen.getByLabelText(/Harvest End/i), { target: { value: "2026-08-20" } });
}

describe("validateCropPlanNumericFields (#1660)", () => {
  it("accepts boundary integer reminder values 0 and 365 and empty expected volume", () => {
    expect(validateCropPlanNumericFields("", "0")).toEqual({
      ok: true,
      expectedVolume: null,
      reminderDaysBefore: 0,
    });
    expect(validateCropPlanNumericFields("  ", "365")).toEqual({
      ok: true,
      expectedVolume: null,
      reminderDaysBefore: 365,
    });
    expect(validateCropPlanNumericFields("125.5", "14")).toEqual({
      ok: true,
      expectedVolume: 125.5,
      reminderDaysBefore: 14,
    });
  });

  it("rejects negative, fractional, empty, and out-of-range reminder days without truncating", () => {
    for (const invalid of ["-1", "3.5", "7.0", "366", "", "   ", "7days"]) {
      const result = validateCropPlanNumericFields("100", invalid);
      expect(result.ok, `expected "${invalid}" to fail`).toBe(false);
    }
  });

  it("rejects zero, negative, and non-numeric expected volumes when provided", () => {
    for (const invalid of ["0", "-10", "-0.5", "abc"]) {
      const result = validateCropPlanNumericFields(invalid, "7");
      expect(result.ok, `expected "${invalid}" to fail`).toBe(false);
    }
  });
});

describe("CropPlansPage numeric validation (#1660)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wallet.address = "GFARMERWALLET123";
    wallet.authenticated = true;
    profileState.profile = { role: "farmer" };
    profileState.isLoaded = true;
    profileState.error = null;

    apiRequest.mockImplementation(async (path: string, options?: { method?: string }) => {
      if (path === "/crop-plans" && (!options?.method || options.method === "GET")) return [];
      if (path === "/crop-plans/aggregate") return { aggregates: [] };
      if (path === "/crop-plans" && options?.method === "POST") {
        return {
          id: "cp-1",
          farmerWallet: "GFARMERWALLET123",
          cropName: "Maize",
          plantedDate: "2026-04-01",
          expectedHarvestStart: "2026-08-01",
          expectedHarvestEnd: "2026-08-20",
          reminderDaysBefore: 7,
          reminderSent: false,
        };
      }
      throw new Error(`unexpected request ${options?.method ?? "GET"} ${path}`);
    });
  });

  it("sets min, max, and step attributes on numeric inputs", async () => {
    render(<CropPlansPage />);
    await waitFor(() => expect(apiRequest).toHaveBeenCalledWith("/crop-plans"));

    const volumeInput = screen.getByLabelText(/Expected Volume/i);
    expect(volumeInput).toHaveAttribute("min", "0.01");
    expect(volumeInput).toHaveAttribute("step", "any");

    const reminderInput = screen.getByLabelText(/Reminder Days Before Harvest/i);
    expect(reminderInput).toHaveAttribute("min", "0");
    expect(reminderInput).toHaveAttribute("max", "365");
    expect(reminderInput).toHaveAttribute("step", "1");
  });

  it("blocks submission for fractional reminderDaysBefore instead of silently truncating via parseInt", async () => {
    render(<CropPlansPage />);
    await waitFor(() => expect(apiRequest).toHaveBeenCalledWith("/crop-plans"));

    fillRequiredPlanFields();
    fireEvent.change(screen.getByLabelText(/Reminder Days Before Harvest/i), {
      target: { value: "3.5" },
    });

    const form = screen.getByRole("button", { name: /Save Crop Plan/i }).closest("form")!;
    fireEvent.submit(form);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /whole number between 0 and 365/i,
    );
    expect(apiRequest).not.toHaveBeenCalledWith(
      "/crop-plans",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("blocks submission for negative or >365 reminderDaysBefore and empty reminder", async () => {
    render(<CropPlansPage />);
    await waitFor(() => expect(apiRequest).toHaveBeenCalledWith("/crop-plans"));

    fillRequiredPlanFields();
    const form = screen.getByRole("button", { name: /Save Crop Plan/i }).closest("form")!;

    for (const invalid of ["-5", "366", ""]) {
      fireEvent.change(screen.getByLabelText(/Reminder Days Before Harvest/i), {
        target: { value: invalid },
      });
      fireEvent.submit(form);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        /whole number between 0 and 365/i,
      );
    }

    expect(apiRequest).not.toHaveBeenCalledWith(
      "/crop-plans",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("blocks submission for zero or negative expected volume", async () => {
    render(<CropPlansPage />);
    await waitFor(() => expect(apiRequest).toHaveBeenCalledWith("/crop-plans"));

    fillRequiredPlanFields();
    const form = screen.getByRole("button", { name: /Save Crop Plan/i }).closest("form")!;

    for (const invalid of ["0", "-25"]) {
      fireEvent.change(screen.getByLabelText(/Expected Volume/i), {
        target: { value: invalid },
      });
      fireEvent.submit(form);
      expect(await screen.findByRole("alert")).toHaveTextContent(
        /Expected volume must be a positive number/i,
      );
    }

    expect(apiRequest).not.toHaveBeenCalledWith(
      "/crop-plans",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("submits valid boundary values (0 reminder days and empty expected volume)", async () => {
    render(<CropPlansPage />);
    await waitFor(() => expect(apiRequest).toHaveBeenCalledWith("/crop-plans"));

    fillRequiredPlanFields();
    fireEvent.change(screen.getByLabelText(/Expected Volume/i), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText(/Reminder Days Before Harvest/i), {
      target: { value: "0" },
    });

    const form = screen.getByRole("button", { name: /Save Crop Plan/i }).closest("form")!;
    fireEvent.submit(form);

    await waitFor(() =>
      expect(apiRequest).toHaveBeenCalledWith("/crop-plans", {
        method: "POST",
        body: expect.objectContaining({
          cropName: "Maize",
          expectedVolume: null,
          reminderDaysBefore: 0,
        }),
      }),
    );
  });
});
