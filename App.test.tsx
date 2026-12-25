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
    expect(app.texts()).toContain("日志与诊断");
    await app.press("返回");
    expect(app.texts()).toContain("选择服务器");
  } else {
    // User already has a saved Emby server in local config
    expect(initialTexts).toContain("首页");
    expect(initialTexts).toContain("媒体库");
    expect(initialTexts).toContain("收藏");

    await app.press("应用设置");
    expect(app.texts()).toContain("外观与配色主题");
    expect(app.texts()).toContain("日志与诊断");
    await app.press("返回");
    expect(app.texts()).toContain("首页");
  }
});

test("diagnostics opens session, previews a local report and switches streams", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 800 });
  await app.press(app.texts().includes("选择服务器") ? "设置" : "应用设置");
  await app.press("日志与诊断");
  await app.waitFor("导出本次记录");
  await app.press("导出本次记录");
  await app.waitFor("保存到本机");
  await app.press("返回");
  await app.press("全部事件");
  await app.waitFor("应用启动");
  await app.press("运行日志");
  await app.waitFor("运行日志由 NSH 管理，仅显示安全摘要。");
  await app.press("返回");
  expect(app.texts()).toContain("外观与配色主题");
});

test("settings exposes playback/subtitle config and third-party tracker sync sections", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 800 });
  await app.press(app.texts().includes("选择服务器") ? "设置" : "应用设置");

  await app.press("播放与字幕");
  expect(app.texts()).toContain("硬件视频解码");
  expect(app.texts()).toContain("剧集自动连播");
  expect(app.texts()).toContain("自定义高级配置（mpv.conf）");

  await app.press("追踪平台同步");
  expect(app.texts()).toContain("播放达标时自动同步进度");
  expect(app.texts()).toContain("Bangumi");
  expect(app.texts()).toContain("AniList");
  expect(app.texts()).toContain("MyAnimeList");
});
