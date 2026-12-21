import { describe, expect, it } from "vitest";
import {
  consumeCallbackResult,
  getCallbackErrorMessage,
} from "../web/src/pages/WorkbenchPage/components/TeambitionConnection";

const MESSAGE_CASES = [
  ["disabled", "管理员", "administrator"],
  ["authorization_denied", "所需权限", "requested permissions"],
  ["invalid_callback", "重新发起连接", "start the connection again"],
  ["browser_binding_required", "同一浏览器", "same browser"],
  ["issuer_mismatch", "授权服务配置", "authorization service configuration"],
  ["authorization_changed", "之前打开的授权页面", "opened earlier"],
  ["scope_changed", "范围配置", "scope configuration"],
  [
    "exchange_failed",
    "授权配置和网络",
    "authorization configuration and network",
  ],
  [
    "organization_mismatch",
    "正确的 Teambition 账号或组织",
    "correct Teambition account or organization",
  ],
  [
    "identity_rejected",
    "有权访问已配置组织",
    "can access the configured organization",
  ],
  ["identity_unavailable", "稍后重试", "Try again later"],
  ["request_failed", "记录失败时间", "note the failure time"],
] as const;

function stubCallbackWindow(href: string): string[] {
  const url = new URL(href);
  const replacements: string[] = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { hash: url.hash, href: url.href },
      history: {
        state: null,
        replaceState: (_state: unknown, _title: string, nextUrl: string) => {
          replacements.push(nextUrl);
        },
      },
    },
  });
  return replacements;
}

describe("TeambitionConnection callback errors", () => {
  it.each(MESSAGE_CASES)(
    "provides actionable Chinese and English text for %s",
    (reason, zh, en) => {
      const chinese = getCallbackErrorMessage(reason, "zh-CN");
      const english = getCallbackErrorMessage(reason, "en-US");
      expect(chinese).toContain(zh);
      expect(english).toContain(en);
      expect(chinese).not.toContain(`reason=${reason}`);
      expect(english).not.toContain(`reason=${reason}`);
    },
  );

  it("uses a distinct message for every backend callbackReason in each language", () => {
    const reasons = MESSAGE_CASES.map(([reason]) => reason);
    expect(
      new Set(reasons.map((reason) => getCallbackErrorMessage(reason, "zh-CN")))
        .size,
    ).toBe(reasons.length);
    expect(
      new Set(reasons.map((reason) => getCallbackErrorMessage(reason, "en-US")))
        .size,
    ).toBe(reasons.length);
  });

  it("returns a whitelisted reason and removes callback fields while preserving the remaining URL", () => {
    const replacements = stubCallbackWindow(
      "https://memhub.example/workbench?from=oauth#/?teambition=error&reason=organization_mismatch&keep=project-1",
    );
    expect(consumeCallbackResult()).toEqual({
      outcome: "error",
      reason: "organization_mismatch",
    });
    expect(replacements).toEqual(["/workbench?from=oauth#/?keep=project-1"]);
  });

  it.each([
    "unknown_reason",
    "__proto__",
    "constructor",
    "<script>alert(1)</script>",
  ])(
    "does not reflect untrusted reason %s and still cleans the URL",
    (untrustedReason) => {
      const replacements = stubCallbackWindow(
        `https://memhub.example/#/?teambition=error&reason=${encodeURIComponent(untrustedReason)}&keep=1`,
      );
      const result = consumeCallbackResult();
      expect(result).toEqual({ outcome: "error", reason: null });
      expect(getCallbackErrorMessage(result!.reason, "zh-CN")).toBe(
        getCallbackErrorMessage(null, "zh-CN"),
      );
      expect(getCallbackErrorMessage(result!.reason, "zh-CN")).not.toContain(
        untrustedReason,
      );
      expect(getCallbackErrorMessage(result!.reason, "en-US")).not.toContain(
        untrustedReason,
      );
      expect(replacements).toEqual(["/#/?keep=1"]);
    },
  );

  it.each([
    "#/?teambition=error",
    "#/?teambition=error&reason=exchange_failed&reason=organization_mismatch",
  ])("uses the generic message for a missing or ambiguous reason", (hash) => {
    const replacements = stubCallbackWindow(`https://memhub.example/${hash}`);
    const result = consumeCallbackResult();
    expect(result).toEqual({ outcome: "error", reason: null });
    expect(getCallbackErrorMessage(result!.reason, "zh-CN")).toBe(
      getCallbackErrorMessage(null, "zh-CN"),
    );
    expect(replacements).toEqual(["/#/"]);
  });

  it("keeps connected handling unchanged and removes an extraneous reason", () => {
    const replacements = stubCallbackWindow(
      "https://memhub.example/#/?teambition=connected&reason=not_for_display",
    );
    expect(consumeCallbackResult()).toEqual({
      outcome: "connected",
      reason: null,
    });
    expect(replacements).toEqual(["/#/"]);
  });
});
