import { describe, expect, it } from "vitest";
import { ApiRequestError, isApiRequestError } from "./apiHelper";

describe("authenticated frontend mutation errors (#1591, #1593)", () => {
  it("classifies 401 responses as authentication failures", () => {
    const err = new ApiRequestError({
      code: "UNAUTHORIZED",
      message: "Authentication required",
      status: 401,
    });
    expect(isApiRequestError(err)).toBe(true);
    expect(err.status).toBe(401);
    expect(err.code).toBe("UNAUTHORIZED");
  });

  it("classifies 403 responses as role failures", () => {
    const err = new ApiRequestError({
      code: "FORBIDDEN",
      message: "FARMER role required",
      status: 403,
    });
    expect(err.status).toBe(403);
    expect(err.message).toContain("FARMER");
  });

  it("ignores unrelated errors", () => {
    expect(isApiRequestError(new Error("network down"))).toBe(false);
  });
});
