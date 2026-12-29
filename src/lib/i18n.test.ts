import { expect, test } from "nsh/test";
import zhCN from "../../locales/zh-CN.json";
import en from "../../locales/en.json";

function collectLeafEntries(
  node: Record<string, unknown>,
  prefix = "",
): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(node)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      entries.push(...collectLeafEntries(value as Record<string, unknown>, fullKey));
    } else {
      entries.push([fullKey, value]);
    }
  }
  return entries;
}

test("zh-CN and en locales have identical leaf key sets and non-empty string values", () => {
  const zhEntries = collectLeafEntries(zhCN as Record<string, unknown>);
  const enEntries = collectLeafEntries(en as Record<string, unknown>);

  const zhKeys = zhEntries.map(([key]) => key).sort();
  const enKeys = enEntries.map(([key]) => key).sort();

  expect(zhKeys.length).toBeGreaterThan(0);
  expect(zhKeys).toEqual(enKeys);

  const invalidZh = zhEntries
    .filter(([, value]) => typeof value !== "string" || value.trim().length === 0)
    .map(([key]) => key);
  const invalidEn = enEntries
    .filter(([, value]) => typeof value !== "string" || value.trim().length === 0)
    .map(([key]) => key);

  expect(invalidZh).toEqual([]);
  expect(invalidEn).toEqual([]);
});
