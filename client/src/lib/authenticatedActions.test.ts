import { describe, expect, it } from "vitest";
import {
  appendPage,
  authorizedWriteHeaders,
  reminderStatus,
  syncConversation,
} from "./authenticatedActions";

describe("authenticated client actions", () => {
  it("requires session and wallet for writes (#1591)", () => {
    expect(() => authorizedWriteHeaders(null, "token")).toThrow();
    expect(() => authorizedWriteHeaders("GABC", null)).toThrow();
    const headers = authorizedWriteHeaders("GABC", "jwt");
    expect(headers.Authorization).toBe("Bearer jwt");
    expect(headers["X-Wallet-Address"]).toBe("GABC");
  });

  it("appends cursor pages without duplicates (#1592)", () => {
    const first = [{ id: "a" }, { id: "b" }];
    const result = appendPage(first, [{ id: "b" }, { id: "c" }]);
    expect(result.items.map((i) => i.id)).toEqual(["a", "b", "c"]);
    expect(result.added).toBe(1);
  });

  it("prevents duplicate reminder requests (#1593)", () => {
    expect(reminderStatus("idle").canRequest).toBe(true);
    expect(reminderStatus("pending").canRequest).toBe(false);
    expect(reminderStatus("sent").canRequest).toBe(false);
    expect(reminderStatus("error").canRequest).toBe(true);
  });

  it("syncs inbox previews and ordering (#1601)", () => {
    const summaries = [
      { id: "c1", lastMessage: "old", updatedAt: 1 },
      { id: "c2", lastMessage: "newer", updatedAt: 2 },
    ];
    const updated = syncConversation(summaries, {
      id: "c1",
      lastMessage: "latest",
      updatedAt: 3,
    });
    expect(updated[0].id).toBe("c1");
    expect(updated[0].lastMessage).toBe("latest");
  });
});
