import { useEffect, useMemo, useState } from "react";
import Button from "@mui/material/Button";
import { useI18n } from "../hooks/I18n";
import { useSetting } from "../hooks/Setting";
import { browser } from "../libs/browser";
import { getRulesWithDefault } from "../libs/storage";
import { STOKEY_RULES } from "../config";
import { applyIndexPreset, isIndexPresetActive } from "../libs/indexPreset";

/**
 * R1 一键预设按钮：popup 顶部与 options 的 Custom 服务页共用。
 * 状态由当前 setting/rules 推导（订阅存储变化自动刷新），
 * 重复点击只会返回“已是目标状态”，不产生重复写入。
 * 说明：不走 hooks/Rules（该 hook 会把同步/API 模块链拉进依赖图，
 * 测试与轻量上下文易受牵连），这里直接读规则存储并在变化后刷新。
 */
export default function IndexPresetButton({ sx }) {
  const i18n = useI18n();
  const { setting } = useSetting();
  const [rules, setRules] = useState([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState(null); // { text, severity }

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const next = await getRulesWithDefault();
        if (active) setRules(next || []);
      } catch (_err) {
        // 读取失败时按“未激活”展示，点击仍会尝试写入。
      }
    };
    void load();
    const listener = (changes) => {
      if (changes && changes[STOKEY_RULES]) void load();
    };
    try {
      browser?.storage?.onChanged?.addListener?.(listener);
    } catch (_err) {
      // 非扩展环境无 storage.onChanged，静默跳过。
    }
    return () => {
      active = false;
      try {
        browser?.storage?.onChanged?.removeListener?.(listener);
      } catch (_err) {
        // ignore
      }
    };
  }, []);

  const active = useMemo(
    () => isIndexPresetActive(setting, rules),
    [setting, rules]
  );

  const handleClick = async () => {
    if (busy) return;
    setBusy(true);
    setStatus(null);
    try {
      await applyIndexPreset();
      setStatus({ text: i18n("popup_index_preset_done"), severity: "success" });
    } catch (err) {
      setStatus({
        text: i18n("popup_index_preset_failed").replace(
          "{error}",
          err?.message || String(err)
        ),
        severity: "error",
      });
    } finally {
      setBusy(false);
    }
  };

  const label = busy
    ? i18n("popup_index_preset_working")
    : active
      ? i18n("popup_index_preset_active")
      : i18n("popup_index_preset");

  return (
    <div className="kt-index-preset" style={sx}>
      <Button
        type="button"
        fullWidth
        size="small"
        variant={active ? "outlined" : "contained"}
        color={active ? "success" : "primary"}
        disabled={busy}
        aria-busy={busy}
        data-kiss-index-preset="1"
        data-active={active ? "1" : "0"}
        onClick={handleClick}
      >
        {label}
      </Button>
      {status && (
        <div
          className={`kt-index-preset__status kt-index-preset__status--${status.severity}`}
          role={status.severity === "error" ? "alert" : "status"}
          style={{
            marginTop: 4,
            fontSize: 12,
            color: status.severity === "error" ? "#d32f2f" : "inherit",
          }}
        >
          {status.text}
        </div>
      )}
    </div>
  );
}