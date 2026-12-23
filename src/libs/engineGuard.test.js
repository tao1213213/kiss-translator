import { withEngineGuard, ENGINE_ALERT_EVENT } from "./engineGuard";
import { getSettingWithDefault, putEngineHealth } from "./storage";

jest.mock("./storage", () => ({
  getSettingWithDefault: jest.fn(),
  putEngineHealth: jest.fn(),
}));
jest.mock("./msg", () => ({ sendBgMsg: jest.fn(() => Promise.resolve()) }));
jest.mock("./client", () => ({ isExt: false }));
jest.mock("../hooks/I18n", () => ({
  getI18n: (_lang, key, fallback) => fallback || key,
}));

const baseArgs = (slug) => ({
  apiSetting: { apiSlug: slug, apiName: slug },
  text: "hello",
  toLang: "zh-CN",
});

const collectAlerts = () => {
  const alerts = [];
  const handler = (event) => alerts.push({ ...event.detail, at: Date.now() });
  window.addEventListener(ENGINE_ALERT_EVENT, handler);
  return { alerts, stop: () => window.removeEventListener(ENGINE_ALERT_EVENT, handler) };
};

beforeEach(() => {
  getSettingWithDefault.mockResolvedValue({ uiLang: "zh", transApis: [] });
  putEngineHealth.mockResolvedValue();
});

test("正常主引擎：看门狗前返回，无提示", async () => {
  const { alerts, stop } = collectAlerts();
  const result = await withEngineGuard(baseArgs("HealthyA"), async () => ({
    trText: "你好",
  }));
  expect(result.trText).toBe("你好");
  expect(alerts).toHaveLength(0);
  stop();
});

test("无响应型：1s 看门狗出可见提示，原请求不被取消，迟到成功仍交付", async () => {
  const { alerts, stop } = collectAlerts();
  const start = Date.now();
  let resolvePrimary;
  let aborted = false;
  const controller = new AbortController();
  controller.signal.addEventListener("abort", () => {
    aborted = true;
  });
  const pending = withEngineGuard(
    { ...baseArgs("SlowB"), signal: controller.signal },
    () => new Promise((resolve) => (resolvePrimary = resolve))
  );
  await new Promise((resolve) => setTimeout(resolve, 1150));
  expect(alerts).toHaveLength(1);
  expect(alerts[0].type).toBe("slow");
  expect(alerts[0].apiSlug).toBe("SlowB");
  expect(alerts[0].at - start).toBeGreaterThanOrEqual(950);
  expect(alerts[0].at - start).toBeLessThan(1400);
  // D4：提示后原请求不被取消
  expect(aborted).toBe(false);
  resolvePrimary({ trText: "迟到但成功" });
  await expect(pending).resolves.toEqual({ trText: "迟到但成功" });
  stop();
});

test("慢主引擎 + Custom 回退：并行回退先成功则交付回退译文并注明", async () => {
  getSettingWithDefault.mockResolvedValue({
    uiLang: "zh",
    transApis: [{ apiSlug: "Custom", apiName: "Custom", url: "https://x" }],
  });
  const calls = [];
  const runOnce = (args) => {
    calls.push(args.apiSetting.apiSlug);
    return args.apiSetting.apiSlug === "Custom"
      ? Promise.resolve({ trText: "回退译文" })
      : new Promise(() => {}); // 主引擎永不返回
  };
  const { alerts, stop } = collectAlerts();
  const pending = withEngineGuard(baseArgs("SlowC"), runOnce);
  await expect(pending).resolves.toEqual({ trText: "回退译文" });
  expect(calls).toEqual(["SlowC", "Custom"]);
  expect(alerts.map((item) => item.type)).toEqual(["slow", "recovered"]);
  expect(alerts[0].fallbackSlug).toBe("Custom");
  expect(alerts[1].via).toBe("Custom");
  stop();
});

test("错误响应型：错误到达立即提示，无备用引擎则明确报错（含引擎名）", async () => {
  const { alerts, stop } = collectAlerts();
  const started = Date.now();
  await expect(
    withEngineGuard(baseArgs("ErrD"), async () => {
      throw new Error("boom");
    })
  ).rejects.toThrow(/ErrD/);
  expect(Date.now() - started).toBeLessThan(1000);
  expect(alerts[0].type).toBe("error");
  expect(alerts[0].apiSlug).toBe("ErrD");
  stop();
});