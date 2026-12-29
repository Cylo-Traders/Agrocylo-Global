import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { apiRequestMock, wallet, profile } = vi.hoisted(() => ({
  apiRequestMock: vi.fn(),
  wallet: { address: null as string | null, authenticated: false },
  profile: {
    profile: null as { role: string } | null,
    isLoaded: true,
    error: null as string | null,
  },
}));

vi.mock("@/hooks/useWallet", () => ({ useWallet: () => ({ ...wallet }) }));
vi.mock("@/context/ProfileContext", () => ({
  useProfile: () => ({ ...profile }),
}));
vi.mock("@/lib/apiHelper", () => ({
  apiRequest: apiRequestMock,
  isApiRequestError: () => false,
}));

import CropPlansPage from "./page";

const FARMER_A = "GFARMERA";
const FARMER_B = "GFARMERB";

interface RequestInit {
  method?: string;
  signal?: AbortSignal;
}

interface PendingRequest {
  signal?: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

/** Unsettled GET /crop-plans and POST /crop-plans calls, in call order. */
let listRequests: PendingRequest[];
let createRequests: PendingRequest[];

function plan(farmerWallet: string, cropName: string) {
  return {
    id: `${farmerWallet}-${cropName}`,
    // The API stores wallets lower-cased while wallets report upper case.
    farmerWallet: farmerWallet.toLowerCase(),
    cropName,
    plantedDate: "2026-01-01",
    expectedHarvestStart: "2026-06-01",
    expectedHarvestEnd: "2026-06-30",
    reminderDaysBefore: 7,
    reminderSent: false,
  };
}

function signIn(address: string) {
  wallet.address = address;
  wallet.authenticated = true;
  profile.profile = { role: "farmer" };
}

function disconnect() {
  wallet.address = null;
  wallet.authenticated = false;
  profile.profile = null;
}

async function settle(action: () => void) {
  await act(async () => action());
}

beforeEach(() => {
  listRequests = [];
  createRequests = [];
  disconnect();
  apiRequestMock.mockReset();
  apiRequestMock.mockImplementation((path: string, init: RequestInit = {}) => {
    if (path !== "/crop-plans") return Promise.resolve({ aggregates: [] });
    const queue = init.method === "POST" ? createRequests : listRequests;
    return new Promise((resolve, reject) => {
      queue.push({ signal: init.signal, resolve, reject });
    });
  });
});

async function renderAs(address: string) {
  signIn(address);
  const view = render(<CropPlansPage />);
  await settle(() => {});
  return {
    ...view,
    update: () => settle(() => view.rerender(<CropPlansPage />)),
  };
}

function fillForm(container: HTMLElement, cropName: string) {
  fireEvent.change(screen.getByPlaceholderText(/Cassava, Maize/), {
    target: { value: cropName },
  });
  const [planted, start, end] = Array.from(
    container.querySelectorAll('input[type="date"]'),
  );
  fireEvent.change(planted, { target: { value: "2026-01-01" } });
  fireEvent.change(start, { target: { value: "2026-06-01" } });
  fireEvent.change(end, { target: { value: "2026-06-30" } });
}

describe("CropPlansPage wallet identity (#1651)", () => {
  it("hides farmer A's plans and refetches when switching directly to farmer B", async () => {
    const view = await renderAs(FARMER_A);
    await settle(() => listRequests[0].resolve([plan(FARMER_A, "Cassava")]));
    expect(screen.getByText("Cassava")).toBeInTheDocument();

    signIn(FARMER_B);
    await view.update();

    expect(screen.queryByText("Cassava")).not.toBeInTheDocument();
    expect(screen.getByText(/Loading your crop plans/)).toBeInTheDocument();
    expect(listRequests).toHaveLength(2);

    await settle(() => listRequests[1].resolve([plan(FARMER_B, "Maize")]));
    expect(screen.getByText("Maize")).toBeInTheDocument();
    expect(screen.queryByText("Cassava")).not.toBeInTheDocument();
  });

  it("aborts and ignores farmer A's response when it arrives after farmer B's", async () => {
    const view = await renderAs(FARMER_A);
    signIn(FARMER_B);
    await view.update();

    expect(listRequests[0].signal?.aborted).toBe(true);
    expect(listRequests[1].signal?.aborted).toBe(false);

    await settle(() => listRequests[1].resolve([plan(FARMER_B, "Maize")]));
    await settle(() => listRequests[0].resolve([plan(FARMER_A, "Cassava")]));

    expect(screen.getByText("Maize")).toBeInTheDocument();
    expect(screen.queryByText("Cassava")).not.toBeInTheDocument();
  });

  it("ignores farmer A's late failure after switching to farmer B", async () => {
    const view = await renderAs(FARMER_A);
    signIn(FARMER_B);
    await view.update();

    await settle(() => listRequests[1].resolve([plan(FARMER_B, "Maize")]));
    await settle(() => listRequests[0].reject(new Error("A failed")));

    expect(screen.getByText("Maize")).toBeInTheDocument();
    expect(screen.queryByText("A failed")).not.toBeInTheDocument();
  });

  it("ignores a response that arrives after disconnecting, even once reconnected", async () => {
    const view = await renderAs(FARMER_A);
    disconnect();
    await view.update();

    expect(listRequests[0].signal?.aborted).toBe(true);
    await settle(() => listRequests[0].resolve([plan(FARMER_A, "Cassava")]));
    expect(screen.getByText("Sign in to manage crop plans")).toBeInTheDocument();
    expect(screen.queryByText("Cassava")).not.toBeInTheDocument();

    signIn(FARMER_B);
    await view.update();
    expect(screen.queryByText("Cassava")).not.toBeInTheDocument();
    expect(screen.getByText(/Loading your crop plans/)).toBeInTheDocument();
  });

  it("clears loaded plans on sign-out and reloads them on the next sign-in", async () => {
    const view = await renderAs(FARMER_A);
    await settle(() => listRequests[0].resolve([plan(FARMER_A, "Cassava")]));

    wallet.authenticated = false;
    await view.update();
    expect(screen.queryByText("Cassava")).not.toBeInTheDocument();

    wallet.authenticated = true;
    await view.update();
    expect(screen.queryByText("Cassava")).not.toBeInTheDocument();
    expect(listRequests).toHaveLength(2);
  });

  it("does not render records owned by a wallet other than the active one", async () => {
    await renderAs(FARMER_A);
    await settle(() =>
      listRequests[0].resolve([plan(FARMER_A, "Cassava"), plan(FARMER_B, "Maize")]),
    );

    expect(screen.getByText("Cassava")).toBeInTheDocument();
    expect(screen.queryByText("Maize")).not.toBeInTheDocument();
  });

  it("does not apply farmer A's pending create to farmer B's form or list", async () => {
    const view = await renderAs(FARMER_A);
    await settle(() => listRequests[0].resolve([]));
    fillForm(view.container, "Cassava");
    fireEvent.click(screen.getByRole("button", { name: "Save Crop Plan" }));
    expect(createRequests).toHaveLength(1);

    signIn(FARMER_B);
    await view.update();
    const cropInput = screen.getByPlaceholderText(/Cassava, Maize/);
    expect(cropInput).toHaveValue("");
    expect(screen.getByRole("button", { name: "Save Crop Plan" })).toBeEnabled();
    fireEvent.change(cropInput, { target: { value: "Yam" } });
    await settle(() => listRequests[1].resolve([plan(FARMER_B, "Maize")]));

    await settle(() => createRequests[0].resolve(plan(FARMER_A, "Cassava")));
    expect(screen.queryByText(/successfully created/)).not.toBeInTheDocument();
    expect(cropInput).toHaveValue("Yam");
    expect(screen.getByText("Maize")).toBeInTheDocument();
    expect(listRequests).toHaveLength(2);
  });

  it("refreshes the list after the active wallet creates a plan", async () => {
    const view = await renderAs(FARMER_A);
    await settle(() => listRequests[0].resolve([]));
    fillForm(view.container, "Cassava");
    fireEvent.click(screen.getByRole("button", { name: "Save Crop Plan" }));

    await settle(() => createRequests[0].resolve(plan(FARMER_A, "Cassava")));
    expect(screen.getByText(/successfully created/)).toBeInTheDocument();
    expect(listRequests).toHaveLength(2);

    await settle(() => listRequests[1].resolve([plan(FARMER_A, "Cassava")]));
    expect(screen.getByText("Cassava")).toBeInTheDocument();
  });
});
