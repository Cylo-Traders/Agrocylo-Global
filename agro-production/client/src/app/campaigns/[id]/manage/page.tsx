"use client";

import { useCallback, useState } from "react";
import { useParams, notFound } from "next/navigation";
import { fetchCampaign } from "@/services/campaignService";
import { trackCampaignViewed } from "@/lib/analytics";
import { classifyError, logErrorWithContext } from "@/lib/errorHandling";
import { CampaignDetailSkeleton } from "@/components/Skeletons";
import { useWallet } from "@/context/WalletContext";
import { useAsyncResource } from "@/hooks/useAsyncResource";
import { useNow } from "@/hooks/useNow";
import { useWalletNetworkGuard } from "@/hooks/useWalletNetworkGuard";
import { CampaignDetailContent } from "@/components/campaigns/CampaignDetailContent";

export default function CampaignDetailPage() {
  const { id } = useParams<{ id: string }>();
  const [investmentOpen, setInvestmentOpen] = useState(false);
  const { address, connected, connect, loading: walletLoading } = useWallet();
  const networkGuard = useWalletNetworkGuard();
  const now = useNow();

  // Callback declared before the resource that runs it, stable per id, and
  // cancellable through the resource's AbortSignal (#1084).
  const loadCampaign = useCallback(
    async (signal: AbortSignal) => {
      try {
        const loadedCampaign = await fetchCampaign(id);
        if (!signal.aborted) trackCampaignViewed(id);
        return loadedCampaign;
      } catch (err: unknown) {
        if (signal.aborted) throw err;
        const classified = classifyError(err, "loadCampaign");
        logErrorWithContext(err, {
          feature: "campaign-detail",
          action: "loadCampaign",
          campaignId: id,
          category: classified.category,
        });
        throw new Error(classified.actionableMessage);
      }
    },
    [id],
  );

  const { data: campaign, error, loading, reload } = useAsyncResource(
    `campaign-manage:${id}`,
    loadCampaign,
  );

  if (loading) return <CampaignDetailSkeleton />;

  if (error)
    return (
      <div className="border border-red-200 bg-red-50 rounded-xl p-6 text-red-700 text-sm space-y-3" role="alert">
        <p>{error}</p>
        <button onClick={reload} className="underline text-red-700 hover:text-red-900">Try again</button>
      </div>
    );
  if (!campaign) notFound();

  return (
    <CampaignDetailContent
      campaign={campaign}
      mode="manage"
      now={now}
      networkGuard={networkGuard}
      connected={connected}
      walletLoading={walletLoading}
      address={address}
      investmentOpen={investmentOpen}
      onConnect={() => connect()}
      onOpenInvest={() => setInvestmentOpen(true)}
      onCloseInvest={() => setInvestmentOpen(false)}
      onIndexed={reload}
    />
  );
}
