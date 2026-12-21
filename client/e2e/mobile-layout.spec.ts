import { expect, test } from "@playwright/test";

const FARMER_ADDRESS =
  "GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37";

const freighterMock = `
  window.freighter = {
    isConnected:     () => Promise.resolve(true),
    getPublicKey:    () => Promise.resolve("${FARMER_ADDRESS}"),
    getNetwork:      () => Promise.resolve("TESTNET"),
    signTransaction: (xdr) => Promise.resolve({ signedTxXdr: xdr }),
  };
  window.freighterApi = window.freighter;
`;

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
});

test.beforeEach(async ({ page }) => {
  await page.addInitScript(freighterMock);
});

async function assertNoHorizontalOverflow(page) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));

  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

test("public pages keep a mobile-safe layout and nav", async ({ page }) => {
  await page.goto("/");
  await assertNoHorizontalOverflow(page);

  await expect(
    page.getByRole("navigation", { name: "Mobile navigation" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Open navigation menu" }).click();
  await expect(page.getByRole("heading", { name: "Menu" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Marketplace" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Wallet" })).toBeVisible();

  await page.goto("/market");
  await assertNoHorizontalOverflow(page);

  await page.goto("/about");
  await assertNoHorizontalOverflow(page);
});

test("dashboard shell keeps mobile navigation accessible", async ({ page }) => {
  await page.goto("/");
  await page.evaluate((address) => {
    localStorage.setItem("walletAddress", address);
    localStorage.setItem("walletNetwork", "Testnet");
  }, FARMER_ADDRESS);

  await page.goto("/dashboard");
  await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  await assertNoHorizontalOverflow(page);

  await page.getByRole("button", { name: "Open navigation menu" }).click();
  await expect(page.getByRole("link", { name: "Overview" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Products" })).toBeVisible();
});

test("messages page uses single-pane mobile navigation without overflow", async ({ page }) => {
  const conversationId = "11111111-1111-4111-8111-111111111111";
  const otherAddress = "GOTHERPARTICIPANT1111111111111111111111111111111111111111";

  await page.route("**/api/v1/conversations", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          id: conversationId,
          campaignId: "22222222-2222-4222-8222-222222222222",
          farmerAddress: FARMER_ADDRESS,
          investorAddress: otherAddress,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
          isArchived: false,
          lastMessage: {
            id: "33333333-3333-4333-8333-333333333333",
            conversationId,
            senderAddress: otherAddress,
            content: "Hello from mobile test",
            createdAt: "2026-01-02T00:00:00.000Z",
          },
        },
      ]),
    });
  });

  await page.route(`**/api/v1/conversations/${conversationId}/messages*`, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        messages: [
          {
            id: "33333333-3333-4333-8333-333333333333",
            conversationId,
            senderAddress: otherAddress,
            content: "Hello from mobile test",
            createdAt: "2026-01-02T00:00:00.000Z",
          },
        ],
      }),
    });
  });

  await page.goto("/");
  await page.evaluate((address) => {
    localStorage.setItem("walletAddress", address);
    localStorage.setItem("walletNetwork", "Testnet");
  }, FARMER_ADDRESS);

  await page.goto("/messages");
  await expect(page.getByRole("heading", { name: "Messages" })).toBeVisible();
  await assertNoHorizontalOverflow(page);

  await page.getByText("Hello from mobile test").first().click();
  await expect(page.getByRole("button", { name: "Back to conversations" })).toBeVisible();
  await assertNoHorizontalOverflow(page);

  await page.getByRole("button", { name: "Back to conversations" }).click();
  await expect(page.getByRole("heading", { name: "Messages" })).toBeVisible();

  await page.goto(`/messages/${conversationId}`);
  await expect(page.getByRole("button", { name: "Back to conversations" })).toBeVisible();
  await assertNoHorizontalOverflow(page);
  await page.getByRole("button", { name: "Back to conversations" }).click();
  await expect(page.getByRole("heading", { name: "Messages" })).toBeVisible();
});
