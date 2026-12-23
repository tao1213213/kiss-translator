import {
  OPT_TRANS_CUSTOMIZE,
  OPT_TRANS_MICROSOFT,
  OPT_TRANS_OPENAI,
  MSG_ENGINE_HEALTH,
} from "../config";
import { getI18n } from "../hooks/I18n";
import { getSettingWithDefault, putEngineHealth } from "./storage";
import { sendBgMsg } from "./msg";
import { isExt } from "./client";
import { logger } from "./log";

/**
 * 翻译引擎守护（R2）：1s 首输出看门狗 + 失败快速提示 + 自动回退。
 *
 * 设计约束（来自 SPEC 决策 A/D4，不得放宽）：
 * - 看门狗 1000ms：请求发出后 1s 内没有任何输出（流式首块或最终结果）
 *   即派发可见提示并启动回退；提示先行，不等回退完成。
 * - 提示后原请求不取消：慢网下主引擎仍可能成功并交付译文（并行回退）。
 * - 回退链按 SPEC 冻结口径：Custom（主）→ 备用可用引擎；Microsoft 是否
 *   入链取决于 D3 根因定位结论，未定位前不入链（见 D3_MICROSOFT_CLEARED）。
 * - 全部失败则抛出含引擎名的明确错误，由 UI 呈现重试/切换动作。
 */
export const ENGINE_WATCHDOG_MS = 1000;
export const ENGINE_ALERT_EVENT = "kiss-engine-alert";

// D3 未定位 Microsoft 扩展内 61s 静默根因前，不把它当作可用备用引擎。
const D3_MICROSOFT_CLEARED = false;

// 同一引擎同类提示 2s 内不重复派发（整页翻译会并发大量请求，避免提示风暴）。
const ALERT_THROTTLE_MS = 2000;
const lastAlertAt = new Map();

// 健康状态写入节流：状态翻转立即写，同状态 10s 内不重复写。
const HEALTH_WRITE_INTERVAL_MS = 10000;
const lastHealthWrite = new Map();

export function dispatchEngineAlert(detail) {
  if (typeof window === "undefined" || !window.dispatchEvent) return;
  const key = `${detail.apiSlug}:${detail.type}`;
  const now = Date.now();
  if (now - (lastAlertAt.get(key) || 0) < ALERT_THROTTLE_MS) return;
  lastAlertAt.set(key, now);
  try {
    window.dispatchEvent(new CustomEvent(ENGINE_ALERT_EVENT, { detail }));
  } catch (err) {
    logger.child("engine-guard").info("dispatch alert", err);
  }
}

async function recordEngineHealth(apiSlug, ok, error) {
  if (!apiSlug) return;
  const prev = lastHealthWrite.get(apiSlug);
  const now = Date.now();
  if (prev && prev.ok === ok && now - prev.at < HEALTH_WRITE_INTERVAL_MS) {
    return;
  }
  lastHealthWrite.set(apiSlug, { ok, at: now });
  try {
    await putEngineHealth({
      [apiSlug]: {
        ok,
        at: now,
        error: ok ? "" : String(error?.message || error || "").slice(0, 200),
      },
    });
  } catch (err) {
    logger.child("engine-guard").info("record health", err);
  }
  if (isExt) {
    // 徽标由后台统一设置；失败显示“!”，成功清除。fire-and-forget。
    sendBgMsg(MSG_ENGINE_HEALTH, { ok }).catch(() => {});
  }
}

/**
 * 选择回退引擎：只取 SPEC 冻结链内的候选（Custom 优先；Microsoft 待 D3）。
 * Custom 必须已配置 url 才算“可用”，未配置时不产生回退请求。
 */
export async function pickFallbackApis(primarySlug) {
  try {
    const setting = await getSettingWithDefault();
    if (setting?.uiLang) cachedUiLang = setting.uiLang;
    const apis = (setting.transApis || []).filter(
      (api) =>
        api.apiSlug !== primarySlug &&
        !api.provider &&
        !api.isDisabled &&
        (api.apiType === OPT_TRANS_CUSTOMIZE || api.apiType === OPT_TRANS_OPENAI
          ? Boolean(api.url?.trim())
          : D3_MICROSOFT_CLEARED && api.apiType === OPT_TRANS_MICROSOFT)
    );
    return apis.sort(
      (a, b) =>
        (b.apiSlug === OPT_TRANS_CUSTOMIZE ? 1 : 0) -
        (a.apiSlug === OPT_TRANS_CUSTOMIZE ? 1 : 0)
    );
  } catch (err) {
    logger.child("engine-guard").info("pick fallback", err);
    return [];
  }
}

const isAbort = (error) => error?.name === "AbortError";

// 失败文案语言取自最近一次读取的 uiLang（读取设置失败时退回 zh）。
let cachedUiLang = "zh";
const wrapEngineError = (apiSlug, apiName, error) =>
  Object.assign(
    new Error(
      engineAlertText(
        cachedUiLang,
        {
          type: "error",
          apiSlug,
          error: String(error?.message || error || "").slice(0, 200),
          fallbackSlug: null,
        },
        apiName || apiSlug
      )
    ),
    { cause: error }
  );

/**
 * 包裹一次翻译执行：runOnce(args) 为原始翻译入口。
 * 主引擎永远不会被守护逻辑取消（D4）；回退请求可被用户取消或
 * 在主引擎先成功时中止。任一引擎先成功即交付其结果。
 */
export async function withEngineGuard(args, runOnce) {
  const primarySlug = args.apiSetting?.apiSlug || "";
  const userChunk = args.onStreamChunk;

  let firstOutput = false;
  let winner = null; // "primary" | "fallback"
  let watchdog = null;
  let fallbackCtl = null;
  let fallbackPromise = null;
  let fallbackStarting = false;
  let fallbackSlug = null;
  let primaryError = null;
  let fallbackError = null;

  let resolveFinal;
  let rejectFinal;
  const final = new Promise((resolve, reject) => {
    resolveFinal = resolve;
    rejectFinal = reject;
  });

  const clearWatchdog = () => {
    if (watchdog) {
      clearTimeout(watchdog);
      watchdog = null;
    }
  };

  const primaryChunk = (chunk) => {
    firstOutput = true;
    clearWatchdog();
    // 回退已交付后，主引擎的迟到流块不得再覆盖 UI。
    if (winner && winner !== "primary") return;
    userChunk?.(chunk);
  };

  const startFallback = async (cause, error) => {
    if (fallbackPromise || fallbackStarting || winner) return;
    fallbackStarting = true;
    try {
      const candidates = await pickFallbackApis(primarySlug);
      if (winner) return;
      const fallbackApi = candidates[0] || null;
      fallbackSlug = fallbackApi?.apiSlug || null;
      // 提示先行：无论是否有备用引擎，立刻让 UI 可见失败/慢响应。
      dispatchEngineAlert({
        type: cause, // "slow" | "error"
        apiSlug: primarySlug,
        error: error?.message || "",
        fallbackSlug,
      });
      if (!fallbackApi) return;

      fallbackCtl = new AbortController();
      const onUserAbort = () => fallbackCtl?.abort();
      args.signal?.addEventListener("abort", onUserAbort, { once: true });
      const fallbackChunk = (chunk) => {
        if (winner && winner !== "fallback") return;
        userChunk?.(chunk);
      };
      fallbackPromise = runOnce({
        ...args,
        apiSetting: fallbackApi,
        onStreamChunk: fallbackChunk,
        signal: fallbackCtl.signal,
      });
      fallbackPromise.then(
        (result) => {
          args.signal?.removeEventListener("abort", onUserAbort);
          if (winner) return;
          winner = "fallback";
          clearWatchdog();
          void recordEngineHealth(fallbackSlug, true);
          dispatchEngineAlert({
            type: "recovered",
            apiSlug: primarySlug,
            via: fallbackSlug,
          });
          resolveFinal(result);
        },
        (err) => {
          args.signal?.removeEventListener("abort", onUserAbort);
          if (winner) return;
          void recordEngineHealth(fallbackSlug, false, err);
          fallbackError = err;
          // 主引擎已失败且回退也失败：全失败，明确报错。
          if (primaryError) {
            winner = "fallback";
            rejectFinal(
              wrapEngineError(primarySlug, args.apiSetting?.apiName, primaryError)
            );
          }
        }
      );
    } finally {
      fallbackStarting = false;
    }
  };

  watchdog = setTimeout(() => {
    watchdog = null;
    if (!firstOutput && !winner) void startFallback("slow");
  }, ENGINE_WATCHDOG_MS);

  const primaryPromise = runOnce({ ...args, onStreamChunk: primaryChunk });
  primaryPromise.then(
    (result) => {
      clearWatchdog();
      if (winner) return;
      winner = "primary";
      void recordEngineHealth(primarySlug, true);
      // 主引擎先成功：中止仍在跑的回退请求，避免浪费配额。
      fallbackCtl?.abort();
      resolveFinal(result);
    },
    async (error) => {
      clearWatchdog();
      if (winner) return;
      if (isAbort(error)) {
        winner = "primary";
        fallbackCtl?.abort();
        rejectFinal(error);
        return;
      }
      primaryError = error;
      void recordEngineHealth(primarySlug, false, error);
      if (fallbackError) {
        winner = "primary";
        rejectFinal(
          wrapEngineError(primarySlug, args.apiSetting?.apiName, error)
        );
        return;
      }
      await startFallback("error", error);
      // 无可用备用引擎：立即抛出明确错误（UI 呈现重试/切换动作）。
      if (!fallbackPromise && !winner) {
        winner = "primary";
        rejectFinal(
          wrapEngineError(primarySlug, args.apiSetting?.apiName, error)
        );
      }
    }
  );

  return final;
}

/** 供 UI 组装失败提示文案（含引擎名与下一步动作）。 */
export function engineAlertText(uiLang, detail, apiName) {
  const name = apiName || detail.apiSlug || "";
  if (detail.type === "recovered") {
    return getI18n(uiLang, "engine_fallback_note", "已回退到 {engine}").replace(
      "{engine}",
      detail.via || ""
    );
  }
  if (detail.type === "slow") {
    return detail.fallbackSlug
      ? getI18n(
          uiLang,
          "engine_slow_fallback",
          "{engine} 1s 无响应，正在回退到 {fallback}"
        )
          .replace("{engine}", name)
          .replace("{fallback}", detail.fallbackSlug)
      : getI18n(
          uiLang,
          "engine_slow_waiting",
          "{engine} 1s 无响应，仍在等待 · 可重试或切换引擎"
        ).replace("{engine}", name);
  }
  return detail.fallbackSlug
    ? getI18n(
        uiLang,
        "engine_error_fallback",
        "{engine} 翻译失败，正在回退到 {fallback}"
      )
        .replace("{engine}", name)
        .replace("{fallback}", detail.fallbackSlug)
    : getI18n(uiLang, "engine_error_plain", "{engine} 翻译失败：{error}")
        .replace("{engine}", name)
        .replace("{error}", detail.error || "");
}