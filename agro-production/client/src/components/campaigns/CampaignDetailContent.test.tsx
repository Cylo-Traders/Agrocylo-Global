import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { CampaignDetailContent } from "./CampaignDetailContent";
import type { CampaignDetail } from "@/types";

vi.mock("next/link", () => ({
  default: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => <a href={href} {...props}>{children}</a>,
}));

vi.mock("@/components/ui/InvestmentModal", () => ({
  default: () => null,
}));

const campaign: CampaignDetail = {
  id: "camp-1",
  onChainId: "42",
  farmerAddress: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  tokenAddress: "TAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  targetAmount: "1000",
  totalRaised: "500",
  status: "FUNDING",
  deadline: new Date(Date.now() + 86_400_000 * 3).toISOString(),
  createdAt: "2026-01-01T00:00:00Z",
  investments: [{ id: "inv-1", investorAddress: "GINVESTOR1111111111111111111111111111111111111111111", amount: "500", createdAt: "2026-01-02T00:00:00Z" }],
  orders: [{ id: "o1" }],
} as CampaignDetail;

const baseProps = {
  campaign,
  now: Date.parse("2026-01-02T00:00:00Z"),
  networkGuard: { blocked: false as const, reason: null },
  connected: true,
  walletLoading: false,
  address: "GUSER",
  investmentOpen: false,
  onConnect: vi.fn(),
  onOpenInvest: vi.fn(),
  onCloseInvest: vi.fn(),
  onIndexed: vi.fn(),
};

describe("CampaignDetailContent", () => {
  it("renders shared campaign fields for view mode", () => {
    const { container } = render(<CampaignDetailContent {...baseProps} mode="view" />);
    expect(screen.getByRole("heading", { name: "Campaign Detail" })).toBeInTheDocument();
    expect(screen.getByText("ID: camp-1")).toBeInTheDocument();
    expect(screen.getByText(campaign.farmerAddress)).toBeInTheDocument();
    expect(screen.getByText(campaign.tokenAddress)).toBeInTheDocument();
    expect(container.textContent).toContain("500 XLM");
    expect(container.textContent).toContain("1000 XLM");
    expect(screen.getByText("3 days remaining")).toBeInTheDocument();
  });

  it("renders shared campaign fields for manage mode", () => {
    render(<CampaignDetailContent {...baseProps} mode="manage" />);
    expect(screen.getAllByRole("heading", { name: "Campaign Detail" }).length).toBeGreaterThan(0);
    expect(screen.getByText("ID: camp-1")).toBeInTheDocument();
    expect(screen.getByText(campaign.farmerAddress)).toBeInTheDocument();
  });

  it("keeps network guard ids mode-specific", () => {
    const { rerender } = render(<CampaignDetailContent {...baseProps} mode="view" networkGuard={{ blocked: true, reason: "Wrong network" }} />);
    expect(screen.getAllByText("Wrong network")[0]).toHaveAttribute("id", "invest-network-guard");

    rerender(<CampaignDetailContent {...baseProps} mode="manage" networkGuard={{ blocked: true, reason: "Wrong network" }} />);
    expect(screen.getAllByText("Wrong network")[0]).toHaveAttribute("id", "manage-invest-network-guard");
  });
});
