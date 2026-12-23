import {
  OPT_TRANS_CUSTOMIZE,
  OPT_TRANS_OPENAI,
} from "../config/apiConstants";
import { GLOBAL_KEY } from "../config/rules";
import {
  getSettingWithDefault,
  getRulesWithDefault,
  setSetting,
  setRules,
} from "./storage";
import { logger } from "./log";

/**
 * Index 翻译一键预设（R1）。
 *
 * 2026-12-23 实测校正：B站 Index-Translate 只接受 OpenAI chat-completions
 * 请求体（model/messages），KISS 的 Custom 类型发的是 {texts,from,to}，
 * 实测返回 400 invalid_request。因此预设不再把 URL 写进 Custom，
 * 而是创建一个专用 OpenAI 兼容实例「Index 翻译」（apiType=OpenAI，带自定义 URL）。
 * 参数来自 2026-12-22/23 实测：温度 0、关思考、批量聚合、key 为占位值。
 * WAF 只放行浏览器 UA 且无扩展 Origin 的请求：请求仍由 background 代发，
 * 并由 background 的 DNR 动态规则剥离 Origin（见 syncCustomApiOriginRules）。
 */
export const INDEX_PRESET_SLUG = "IndexTranslate";
export const INDEX_PRESET_NAME = "Index 翻译";
export const INDEX_PRESET_FIELDS = {
  url: "https://index-translate.bilibili.com/v1/chat/completions",
  key: "index",
  model: "Index-Translate-35B-A3B",
  // 实测：Index 35B 批量 JSON 偶发缺 id → “Translation IDs do not cover the input”，
  // 改用逐段请求（non-batch）确保不漏译；fetchLimit 控制并发。
  useBatchFetch: false,
  batchSize: 20,
  batchConcurrency: 10,
  fetchLimit: 6,
  temperature: 0,
  thinkingMode: "disabled",
  useStream: false,
  isDisabled: false,
};

/** 判断预设是否已生效（幂等点击据此直接返回，不产生重复写入）。 */
export const isIndexPresetActive = (setting, rules) => {
  const presetApi = (setting?.transApis || []).find(
    (api) => api.apiSlug === INDEX_PRESET_SLUG
  );
  const globalRule = (rules || []).find((rule) => rule.pattern === GLOBAL_KEY);
  const tranboxSlugs = setting?.tranboxSetting?.apiSlugs;
  return Boolean(
    presetApi &&
      presetApi.apiType === OPT_TRANS_OPENAI &&
      Object.entries(INDEX_PRESET_FIELDS).every(
        ([key, value]) => presetApi[key] === value
      ) &&
      globalRule?.apiSlug === INDEX_PRESET_SLUG &&
      // 翻译框/输入框/字幕也需指向 Index 实例，否则这些入口仍走默认引擎
      // （夸克内 Microsoft 实测 61s 静默失败），见 SPEC A3-2。
      Array.isArray(tranboxSlugs) &&
      tranboxSlugs.includes(INDEX_PRESET_SLUG) &&
      setting?.inputRule?.apiSlug === INDEX_PRESET_SLUG &&
      setting?.subtitleSetting?.apiSlug === INDEX_PRESET_SLUG
  );
};

/**
 * 应用预设：创建/更新专用 OpenAI 兼容实例「Index 翻译」；
 * 全局规则与翻译框/输入框/字幕入口切到该实例；其余站点规则原样保留。
 * 写入沿用现有 storage 封装（双重 JSON 编码由该层统一处理）。
 * @returns {Promise<{changed: boolean}>} changed=false 表示已是目标状态（幂等）
 */
export async function applyIndexPreset() {
  const setting = await getSettingWithDefault();
  const rules = await getRulesWithDefault();
  if (isIndexPresetActive(setting, rules)) {
    return { changed: false };
  }

  const transApis = Array.isArray(setting.transApis) ? setting.transApis : [];
  const hasPreset = transApis.some((api) => api.apiSlug === INDEX_PRESET_SLUG);
  const nextApis = hasPreset
    ? transApis.map((api) =>
        api.apiSlug === INDEX_PRESET_SLUG
          ? { ...api, ...INDEX_PRESET_FIELDS, isDisabled: false }
          : api
      )
    : [
        ...transApis,
        {
          apiSlug: INDEX_PRESET_SLUG,
          apiName: INDEX_PRESET_NAME,
          apiType: OPT_TRANS_OPENAI,
          sourceType: "network",
          modelListUrl: "",
          ...INDEX_PRESET_FIELDS,
        },
      ];

  const hasGlobal = rules.some((rule) => rule.pattern === GLOBAL_KEY);
  const nextRules = hasGlobal
    ? rules.map((rule) =>
        rule.pattern === GLOBAL_KEY
          ? { ...rule, apiSlug: INDEX_PRESET_SLUG }
          : rule
      )
    : [...rules, { pattern: GLOBAL_KEY, apiSlug: INDEX_PRESET_SLUG }];

  const nextSetting = {
    ...setting,
    transApis: nextApis,
    tranboxSetting: {
      ...(setting.tranboxSetting || {}),
      apiSlugs: [INDEX_PRESET_SLUG],
    },
    inputRule: {
      ...(setting.inputRule || {}),
      apiSlug: INDEX_PRESET_SLUG,
    },
    subtitleSetting: {
      ...(setting.subtitleSetting || {}),
      apiSlug: INDEX_PRESET_SLUG,
    },
  };

  // 先写服务再写全局默认：中途失败时不会出现“默认指向未配置服务”的中间态。
  await setSetting(nextSetting);
  await setRules(nextRules);
  logger.child("index-preset").info("Index preset applied");
  return { changed: true };
}

// 保留导出以兼容旧引用（Custom 不再作为 Index 预设载体）。
export { OPT_TRANS_CUSTOMIZE };
