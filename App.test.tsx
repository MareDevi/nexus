import { expect, open, test } from "nsh/test";

test("opens app, navigates to settings, and can open add-server dialog", async () => {
  const app = await open("./App.tsx");
  const initialTexts = app.texts();

  if (initialTexts.includes("选择服务器")) {
    await app.press("添加服务器");
    expect(app.texts()).toContain("添加 Emby 服务器");
    await app.press("取消");

    await app.press("设置");
    expect(app.texts()).toContain("外观与配色主题");
    await app.press("返回");
    expect(app.texts()).toContain("选择服务器");
  } else {
    // User already has a saved Emby server in local config
    expect(initialTexts).toContain("首页");
    expect(initialTexts).toContain("媒体库");
    expect(initialTexts).toContain("收藏");

    await app.press("应用设置");
    expect(app.texts()).toContain("外观与配色主题");
    await app.press("返回");
    expect(app.texts()).toContain("首页");
  }
});
