import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { isMobileWorkbenchLocation } from "./mobile-workbench-route.js";

describe("mobile workbench route", () => {
  it("accepts history routes when the server supports SPA fallback", () => {
    assert.equal(
      isMobileWorkbenchLocation({
        hash: "",
        pathname: "/mobile",
        search: "",
      }),
      true,
    );
  });

  it("accepts query routes so phones can enter through the root page", () => {
    assert.equal(
      isMobileWorkbenchLocation({
        hash: "",
        pathname: "/",
        search: "?view=mobile",
      }),
      true,
    );
  });

  it("accepts hash routes for strict static hosts", () => {
    assert.equal(
      isMobileWorkbenchLocation({
        hash: "#/mobile",
        pathname: "/",
        search: "",
      }),
      true,
    );
  });

  it("keeps normal desktop routes unchanged", () => {
    assert.equal(
      isMobileWorkbenchLocation({
        hash: "",
        pathname: "/",
        search: "",
      }),
      false,
    );
  });

  it("accepts both legacy layouts with or without the mobile view parameter", () => {
    for (const layout of ["wide", "narrow"]) {
      for (const view of ["", "view=mobile&"]) {
        assert.equal(
          isMobileWorkbenchLocation({
            hash: "",
            pathname: "/",
            search: `?${view}layout=${layout}&session=s-1`,
          }),
          true,
        );
      }
    }
  });

  it("ignores layout values outside the two legacy bookmarks", () => {
    assert.equal(
      isMobileWorkbenchLocation({ hash: "", pathname: "/", search: "?layout=other" }),
      false,
    );
  });
});
