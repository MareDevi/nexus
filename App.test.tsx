import { expect, open, test } from "nsh/test";

test("opens server hub, opens add-server dialog, and switches theme & radius in settings", async () => {
  const app = await open("./App.tsx");
  expect(app.texts()).toContain("选择服务器");

  await app.press("添加服务器");
  expect(app.texts()).toContain("添加 Emby 服务器");

  await app.press("取消");

  await app.press("设置");
  expect(app.texts()).toContain("外观与配色主题");

  await app.press("Nord");
  await app.press("柔和 12");
  await app.press("浅色");
  expect(app.texts()).toContain("当前方案：Nord · 圆角 12px · 浅色");

  // Restore defaults so local config stays clean after test
  await app.press("默认中性");
  await app.press("标准 8");
  await app.press("深色");
  expect(app.texts()).toContain("当前方案：默认中性 · 圆角 8px · 深色");

  await app.press("返回");
  expect(app.texts()).toContain("选择服务器");
});
