// Quaver — 渲染层配置映射单测（纯 Node，不需要浏览器）。
// prefs.ts 是 TS + 依赖 DOM，这里用 vite 的 build API 现打包成 JS，再注入最小
// window/document/localStorage 桩，验证「配置文件取值 ⇄ 内部枚举」的双向映射与写盘键名
// —— 这层写错了最难从界面上看出来。
// 跑： node scripts/verify-prefs-map.ts
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build as viteBuild } from "vite";

const UI_ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT_DIR = mkdtempSync(join(tmpdir(), "quaver-prefs-"));
const OUT = join(OUT_DIR, "bundle.mjs");

// 临时入口：把 prefs 与 config 的导出合到一处（lib 模式单入口，写绝对路径最省事）
writeFileSync(join(OUT_DIR, "entry.ts"), `
export * from ${JSON.stringify(join(UI_ROOT, "src/lib/prefs.ts"))};
export { loadConfig, resetConfig, configInfo } from ${JSON.stringify(join(UI_ROOT, "src/lib/config.ts"))};
`);

const res = await viteBuild({
  configFile: false,
  logLevel: "error",
  define: { "import.meta.env.DEV": "true" }, // config.ts 的 dev 钩子分支
  build: {
    write: false,
    target: "esnext",
    minify: false,
    lib: { entry: join(OUT_DIR, "entry.ts"), formats: ["es"], fileName: () => "bundle.mjs" },
  },
});

const chunk = res[0].output.find((o) => o.type === "chunk");

writeFileSync(OUT, chunk.code);

// 后续 import(?query) 会复用同一文件路径的 ESM 缓存：改完源码重新打包后，覆写后再复制一份带版本号的副本
for (let i = 0; i < 4; i++) copyFileSync(OUT, OUT + '.' + i + '.mjs');

// —— 最小 DOM 桩 ——
const ls = new Map<string, string>();
const cssVars = new Map<string, string>();
const htmlDataset: Record<string, string> = {};
const htmlClasses = new Set<string>();
const bodyClasses = new Set<string>();
const bodyDataset: Record<string, string> = {};
const mkClassList = (set: Set<string>) => ({ toggle: (n: string, on: boolean) => (on ? set.add(n) : set.delete(n)), contains: (n: string) => set.has(n) });

Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => (ls.has(k) ? ls.get(k) : null),
    setItem: (k: string, v: string) => void ls.set(k, String(v)),
    removeItem: (k: string) => void ls.delete(k),
  },
});

Object.assign(globalThis, {
  document: {
    documentElement: {
      dataset: htmlDataset,
      classList: mkClassList(htmlClasses),
      style: {
        setProperty: (k: string, v: string) => void cssVars.set(k, v),
        removeProperty: (k: string) => void cssVars.delete(k),
        getPropertyValue: (k: string) => cssVars.get(k) ?? "",
      },
    },
    body: { classList: mkClassList(bodyClasses), dataset: bodyDataset },
    addEventListener: () => {},
    visibilityState: "visible",
  },
});

Object.assign(globalThis, {
  window: {
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: () => {},
    setTimeout,
    clearTimeout,
    // 故意不给 quaverCSD / quaverConfig：浏览器 dev 的形态
  },
});

const P = await import(OUT);

let pass = 0, fail = 0;
const section = (title: string) => console.log(`\n=== ${title} ===`);

const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const eq = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
const conf = () => JSON.parse(ls.get("quaver.conf.v1") ?? "{}");
const seed = (o) => { ls.set("quaver.conf.v1", JSON.stringify(o)); };
const settle = () => new Promise((r) => setTimeout(r, 450)); // 等合并落盘窗口（400ms）走完

// ——— 默认值（无配置文件）———
section("默认值 / 回落");

await P.loadConfig();

eq("主题默认 dark", P.getTheme(), "dark");

eq("装饰默认 csd", P.getDecor(), "csd");

eq("关闭行为默认 tray", P.getCloseAction(), "tray");

eq("后端默认 Liino", P.getDecode(), "Liino");

eq("音质 fallback 默认 no-atmos", P.getFallbackSort(), "no-atmos");

eq("淡入淡出默认 normal", P.getFade(), "normal");

eq("音频设备默认 auto", P.getAudioDevice(), "auto");

eq("Liino 自适应采样率默认关（固定 48 kHz）", P.getAdaptiveRate(), false);

eq("Liino 切声卡时钟默认关（立即出声）", P.getAdaptiveRateSwitch(), false);

eq("上一首逻辑默认 replay（重放）", P.getPrevBehavior(), "replay");

eq("睡眠禁止默认开", P.getInhibitSleep(), true);

eq("自动检查更新默认开", P.getAutoCheck(), true);

eq("更新渠道默认 stable", P.getUpdateChannel(), "stable");

eq("已提醒版本标识默认空", P.getLastNotified(), "");

eq("字体默认（系统默认）", [P.getUiFont(), P.getLyricFont(), P.getDesktopLyricsFont()], ["system", "system", "system"]);

eq("背景默认关闭（只有主题底色）", P.getBackgroundMode(), "off");

eq("背景图默认未选择", P.getBackgroundImage(), "");

eq("背景流动速度默认 1", P.getBackgroundFlow(), 1);

eq("首页背景风格默认 Quaver Design", P.getBackgroundRenderer(), "quaver");

eq("首页背景模糊默认 70px", P.getBackgroundBlur(), 70);

eq("歌词页背景风格默认网格渐变", P.getNpBackgroundRenderer(), "mesh");

eq("控制条默认底部停靠", P.getControlBarMode(), "bottom");

ls.set("quaver.conf.v1", JSON.stringify({ "Style.ControlBar": "bad" })); await P.loadConfig();

eq("控制条模式坏值回落停靠", P.getControlBarMode(), "bottom");

ls.set("quaver.conf.v1", JSON.stringify({ "Style.PlaylistMode": "bad" })); await P.loadConfig();

eq("歌单模式坏值回落菜单栏", P.getPlaylistMode(), "menu");

eq("菜单毛玻璃默认开", P.getMenuBlur(), true);

eq("歌词辅助默认翻译", P.getLyricAux(), "translation");

eq("翻译门面默认开", P.getShowTrans(), true);

check("内置字体列表能被反查成预设", P.fontKeyOf('"Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", SimSun, serif') === "serif");

check("空字体值 = 系统默认", P.fontKeyOf("") === "system");

check("自定义字体族列表归为 custom", P.fontKeyOf('"LXGW WenKai", serif') === "custom");

// ——— 内部枚举 → 配置取值（写盘键名）———
section("写盘：内部枚举 → 配置取值");

P.setTheme("system");   eq("ThemeMode.system → follow-system", conf()["Style.Style"], "follow-system");

P.setTheme("light");    eq("ThemeMode.light → light", conf()["Style.Style"], "light");

P.setTheme("dark");     eq("ThemeMode.dark → dark", conf()["Style.Style"], "dark");

P.setDecode("Blink");   eq("Blink → Chromium", conf()["Playing.Backend"], "Chromium");

P.setDecode("MPV");     eq("MPV → MPV", conf()["Playing.Backend"], "MPV");

P.setDecode("MPVCompat"); eq("MPVCompat → 原生兼容", conf()["Playing.Backend"], "MPVCompat");

P.setDecode("Liino");     eq("Liino → 实验性原生模式", conf()["Playing.Backend"], "Liino");

P.setFallbackSort("rank");  eq("rank → FallbackToQMAtmos=True", conf()["Quality.FallbackToQMAtmos"], "True");

P.setFallbackSort("no-atmos"); eq("no-atmos → False", conf()["Quality.FallbackToQMAtmos"], "False");

P.setDecor("ssd");      eq("Decor 键名", conf()["Window.Decor"], "ssd");

P.setCloseAction("quit"); eq("CloseAction 键名", conf()["Window.CloseAction"], "quit");

P.setAudioDevice("pipewire"); eq("AudioDevice 键名", conf()["Playing.AudioDevice"], "pipewire");

P.setAdaptiveRate(true); eq("AdaptiveRate 键名", conf()["Playing.AdaptiveRate"], "True");

eq("AdaptiveRate 读回 true", P.getAdaptiveRate(), true);

P.setAdaptiveRate(false); eq("AdaptiveRate 关回落 False", conf()["Playing.AdaptiveRate"], "False");

P.setAdaptiveRateSwitch(true); eq("AdaptiveRateSwitch 键名", conf()["Playing.AdaptiveRateSwitch"], "True");

eq("AdaptiveRateSwitch 读回 true", P.getAdaptiveRateSwitch(), true);

P.setAdaptiveRateSwitch(false); eq("AdaptiveRateSwitch 关回落 False", conf()["Playing.AdaptiveRateSwitch"], "False");

P.setFade("long");      eq("Fade 键名", conf()["Playing.Fade"], "long");

P.setPrevBehavior("previous"); eq("previous → PrevReplay=False", conf()["Playing.PrevReplay"], "False");

P.setPrevBehavior("replay");   eq("replay → True", conf()["Playing.PrevReplay"], "True");

P.setInhibitSleep(false); eq("睡眠禁止关 → InhibitSleep=False", conf()["Playing.InhibitSleep"], "False");

P.setInhibitSleep(true);  eq("睡眠禁止开 → True", conf()["Playing.InhibitSleep"], "True");

P.setReportListenTime(false); eq("听歌时长上报关 → ReportListenTime=False", conf()["Playing.ReportListenTime"], "False");

P.setReportListenTime(true);  eq("听歌时长上报开 → True", conf()["Playing.ReportListenTime"], "True");

P.setDesktopLyricsLocked(true);  eq("桌面歌词固定 → Locked=True", conf()["DesktopLyrics.Locked"], "True");

eq("桌面歌词固定读回", P.getDesktopLyricsLocked(), true);

P.setDesktopLyricsLocked(false); eq("桌面歌词解除固定 → Locked=False", conf()["DesktopLyrics.Locked"], "False");

eq("桌面歌词解除固定读回", P.getDesktopLyricsLocked(), false);

P.setAutoCheck(false);        eq("自动检查关 → Update.AutoCheck=False", conf()["Update.AutoCheck"], "False");

P.setAutoCheck(true);         eq("自动检查开 → True", conf()["Update.AutoCheck"], "True");

P.setUpdateChannel("nightly"); eq("渠道 nightly → Update.Channel", conf()["Update.Channel"], "nightly");

P.setUpdateChannel("beta");    eq("渠道 beta → Update.Channel", conf()["Update.Channel"], "beta");

eq("渠道 beta 原样读回", P.getUpdateChannel(), "beta");

P.setUpdateChannel("stable");  eq("渠道 stable → Update.Channel", conf()["Update.Channel"], "stable");

P.setLastNotified("nightly:1.2.0-abc1234");

eq("跳过版本标识原样存取", P.getLastNotified(), "nightly:1.2.0-abc1234");

P.setLastNotified("");

// 背景（默认主题的环境色层）：模式 / 自定义图路径 / 模糊强度
P.setBackgroundMode("off");     eq("BackgroundMode.off → off", conf()["Style.Background"], "off");

P.setBackgroundMode("custom");  eq("BackgroundMode.custom → custom", conf()["Style.Background"], "custom");

P.setBackgroundMode("cover");   eq("BackgroundMode.cover → cover", conf()["Style.Background"], "cover");

P.setBackgroundImage("/home/me/pics/bg.jpg");

P.setBackgroundRenderer("quaver");

eq("首页背景风格写盘", conf()["Style.BackgroundRenderer"], "quaver");

P.setNpBackgroundRenderer("quaver");

eq("歌词页背景风格写盘", conf()["Style.NpBackgroundRenderer"], "quaver");

P.setBackgroundRenderer("mesh");

eq("首页背景风格回默认", conf()["Style.BackgroundRenderer"], "mesh");

P.setNpBackgroundRenderer("mesh");

eq("歌词页背景风格回默认", conf()["Style.NpBackgroundRenderer"], "mesh");

eq("背景图路径写盘", conf()["Style.BackgroundImage"], "/home/me/pics/bg.jpg");

P.setBackgroundFlow(1.5);

eq("流动速度拖拽即时进内存", P.getBackgroundFlow(), 1.5);

await settle();

eq("流动速度是高频项 → 合并后落盘一次", conf()["Style.BackgroundFlow"], "1.5");

P.setBackgroundFlow(9999);

eq("越界值即时夹紧到上界", P.getBackgroundFlow(), 2);

P.setBackgroundFlow(1);

P.setBackgroundBlur(35);

eq("背景模糊拖拽即时进内存", P.getBackgroundBlur(), 35);

await settle();

eq("背景模糊合并后落盘一次", conf()["Style.BackgroundBlur"], "35");

P.setBackgroundBlur(9999);

eq("背景模糊越界即时夹紧", P.getBackgroundBlur(), 120);

P.setBackgroundBlur(70);

await settle();

// 浮层菜单的毛玻璃（[Style] MenuBlur）：一棵布尔开关，落 False/True
P.setMenuBlur(false); eq("关闭菜单毛玻璃 → MenuBlur=False", conf()["Style.MenuBlur"], "False");

eq("读回来也是关", P.getMenuBlur(), false);

P.setMenuBlur(true);  eq("开启 → True", conf()["Style.MenuBlur"], "True");

// 正在播放页频谱（[Style] Spectrum / SpectrumMode）：开关 + 内置/插件模式 id
eq("频谱默认关闭", [P.getSpectrumEnabled(), P.getSpectrumMode()], [false, "bars"]);

P.setSpectrumEnabled(true); eq("频谱开启 → True", [P.getSpectrumEnabled(), conf()["Style.Spectrum"]], [true, "True"]);

P.setSpectrumMode("mirror"); eq("频谱形态 → mirror", [P.getSpectrumMode(), conf()["Style.SpectrumMode"]], ["mirror", "mirror"]);

P.setSpectrumMode("plugin-custom"); eq("插件频谱模式 id 原样存取", [P.getSpectrumMode(), conf()["Style.SpectrumMode"]], ["plugin-custom", "plugin-custom"]);

P.setSpectrumMode("Bad Mode!"); eq("非法频谱模式 id 被忽略", P.getSpectrumMode(), "plugin-custom");

P.setSpectrumEnabled(false); P.setSpectrumMode("bars");

// 播放控制条（[Style] ControlBar）：bottom=底部行停靠（默认）｜floating=Content View 内悬浮
P.setControlBarMode("floating");

eq("悬浮 → floating", [P.getControlBarMode(), conf()["Style.ControlBar"]], ["floating", "floating"]);

check("body 悬浮 class/data 属性同步", bodyClasses.has("control-bar-floating") && bodyDataset.controlBar === "floating", JSON.stringify({cls:[...bodyClasses], ds:bodyDataset}));

P.setControlBarMode("bottom");

eq("底部 → bottom", [P.getControlBarMode(), conf()["Style.ControlBar"]], ["bottom", "bottom"]);

check("body 底部 class/data 属性同步", !bodyClasses.has("control-bar-floating") && bodyDataset.controlBar === "bottom", JSON.stringify({cls:[...bodyClasses], ds:bodyDataset}));

// SAFETY: 故意传非法值，验证配置层白名单回落（不是类型证据丢失）。
P.setControlBarMode("bad" as any);

eq("非法写入回落 bottom", [P.getControlBarMode(), conf()["Style.ControlBar"]], ["bottom", "bottom"]);

// 歌单显示模式（[Style] PlaylistMode）：menu=菜单栏（默认，侧栏列歌单）｜collection=歌单集合页
P.setPlaylistMode("collection");

eq("集合页 → collection", [P.getPlaylistMode(), conf()["Style.PlaylistMode"]], ["collection", "collection"]);

check("body 集合页 class/data 属性同步（首屏没上过屏 → 直接落终态）", bodyClasses.has("playlist-collection") && bodyDataset.playlistMode === "collection", JSON.stringify({cls:[...bodyClasses], ds:bodyDataset}));

P.setPlaylistMode("menu");

eq("菜单栏 → menu", [P.getPlaylistMode(), conf()["Style.PlaylistMode"]], ["menu", "menu"]);

// 形态真的变了走「淡出 → 换布局 → 淡入」两拍，body 状态在淡出走完后才落（见 prefs.applyPlaylistModeKind）
await settle();

check("body 菜单栏 class/data 属性同步", !bodyClasses.has("playlist-collection") && bodyDataset.playlistMode === "menu", JSON.stringify({cls:[...bodyClasses], ds:bodyDataset}));

// SAFETY: 故意传非法值，验证配置层白名单回落（不是类型证据丢失）。
P.setPlaylistMode("bad" as any);

eq("非法写入回落 menu", [P.getPlaylistMode(), conf()["Style.PlaylistMode"]], ["menu", "menu"]);

P.setMenuBlur(true);  eq("开启 → True", conf()["Style.MenuBlur"], "True");

// 三档替换关系：写 LyricAux 同时写兼容键 ShowTranslation
P.setLyricAux("off");

eq("翻译选项 off", [P.getLyricAux(), conf()["Style.LyricAux"], conf()["Style.ShowTranslation"]], ["off", "off", "False"]);

P.setLyricAux("romanization");

eq("翻译选项 romanization", [P.getLyricAux(), conf()["Style.LyricAux"], conf()["Style.ShowTranslation"]], ["romanization", "romanization", "False"]);

P.setLyricAux("translation");

eq("翻译选项 translation", [P.getLyricAux(), conf()["Style.LyricAux"], conf()["Style.ShowTranslation"]], ["translation", "translation", "True"]);

eq("读回来也是开", P.getMenuBlur(), true);

// —— 歌词设置（[Lyrics] 段）：繁简 / 在线 TTML / 地址 / 本地库目录 ——
P.setChineseConvert("traditional");

eq("繁简 traditional → 写盘", conf()["Lyrics.ChineseConvert"], "traditional");

eq("繁简读回", P.getChineseConvert(), "traditional");

P.setChineseConvert("simplified");

eq("繁简 simplified → 写盘", conf()["Lyrics.ChineseConvert"], "simplified");

P.setChineseConvert("off");

eq("繁简 off → 写盘", [P.getChineseConvert(), conf()["Lyrics.ChineseConvert"]], ["off", "off"]);

P.setOnlineTtml(false);

eq("在线 TTML 关 → OnlineTtml=False", conf()["Lyrics.OnlineTtml"], "False");

eq("在线 TTML 关读回 false", P.getOnlineTtml(), false);

P.setOnlineTtml(true);

eq("在线 TTML 开 → True", conf()["Lyrics.OnlineTtml"], "True");

P.setTtmlDatabase("https://mirror.example/%p/%s.ttml");

eq("TTML 地址合法写入", conf()["Lyrics.TtmlDatabase"], "https://mirror.example/%p/%s.ttml");

P.setTtmlDatabase("ftp://bad/%s"); // 非法（非 http(s)）→ 回落默认

eq("TTML 地址非法回落默认", P.getTtmlDatabase(), "https://amlldb.bikonoo.com/%p/%s.ttml");

P.setTtmlDatabase("https://x.example/%p.nolyric"); // 缺 %s → 非法 → 回落

eq("TTML 地址缺 %s 回落默认", P.getTtmlDatabase(), "https://amlldb.bikonoo.com/%p/%s.ttml");

P.setTtmlLibrary("/home/me/ttml-db");

eq("本地库目录写盘", conf()["Lyrics.TtmlLibrary"], "/home/me/ttml-db");

eq("本地库目录读回", P.getTtmlLibrary(), "/home/me/ttml-db");

P.setTtmlLibrary("");

eq("本地库清空 = 关", P.getTtmlLibrary(), "");

// 音乐缓存位置（[Playing] MusicCacheDir）：留空 = 平台默认缓存目录（Linux XDG_CACHE_HOME /
// Windows·macOS Quaver Cache），只认绝对路径 —— 相对路径会跟着进程 cwd 漂。
eq("缓存位置默认空（= 平台默认）", P.getMusicCacheDir(), "");

P.setMusicCacheDir("/home/me/quaver-cache");

eq("缓存位置写盘", conf()["Playing.MusicCacheDir"], "/home/me/quaver-cache");

eq("缓存位置读回", P.getMusicCacheDir(), "/home/me/quaver-cache");

P.setMusicCacheDir("D:\\QuaverCache");

eq("Windows 盘符路径也认", P.getMusicCacheDir(), "D:\\QuaverCache");

P.setMusicCacheDir("relative/cache");

eq("相对路径回落空（走平台默认）", [P.getMusicCacheDir(), conf()["Playing.MusicCacheDir"]], ["", ""]);

P.setMusicCacheDir("/tmp/bad\nname");

eq("换行路径回落空", P.getMusicCacheDir(), "");

P.setMprisLrc(false);

eq("asText 纯文本档 → MprisLrc=False", [P.getMprisLrc(), conf()["Lyrics.MprisLrc"]], [false, "False"]);

P.setMprisLrc(true);

eq("asText LRC 档 → MprisLrc=True", [P.getMprisLrc(), conf()["Lyrics.MprisLrc"]], [true, "True"]);

// 浏览器兜底模式存的是整份内存快照（键名应与 conf 的 Section.Key 完全一致，不能混进旧的 localStorage 键）
const keys = Object.keys(conf());

check("写盘键名齐全（Section.Key 风格）", [
  "Style.Style", "Style.DefaultUIFonts", "Style.DefaultLyricsFonts",
  "Style.Background", "Style.BackgroundImage", "Style.BackgroundFlow", "Style.BackgroundBlur", "Style.BackgroundRenderer", "Style.NpBackgroundRenderer", "Style.MenuBlur",
  "Window.Decor", "Window.CloseAction",
  "Playing.Backend", "Playing.AudioDevice", "Playing.AdaptiveRate", "Playing.AdaptiveRateSwitch", "Playing.Fade", "Playing.PrevReplay", "Playing.InhibitSleep", "Playing.ReportListenTime",
  "Quality.DefaultQuality", "Quality.FallbackToQMAtmos",
  "Update.AutoCheck", "Update.Channel", "Update.LastNotified",
].every((k) => keys.includes(k)), keys.join(","));

check("没有旧 localStorage 键残留", !keys.some((k) => k.startsWith('quaver.')), keys.join(","));

// ——— 字体：预设下拉 + 可直接编辑的 font-family 列表 ———
section("字体：预设与手填");

P.setUiFontPreset("serif");

eq("预设即时写进内存（不等落盘）", P.getUiFontList(), P.FONT_PRESETS.serif.css);

check("--font-ui 生效", /serif/i.test(cssVars.get("--font-ui") ?? ""), cssVars.get("--font-ui"));

eq("写完能反查回同一预设", P.getUiFont(), "serif");

await settle();

check("预设落盘（合并 400ms 后）", /Source Han Serif SC/.test(conf()["Style.DefaultUIFonts"]), conf()["Style.DefaultUIFonts"]);

P.setUiFontPreset("system");

eq("system 预设写空值", P.getUiFontList(), "");

check("空值 = 移除 --font-ui（走内置默认栈）", !cssVars.has("--font-ui"), cssVars.get("--font-ui"));

// 设置页输入框走的就是这两条：applyList（逐字符）+ 失焦规范化
P.setUiFontList('"LXGW WenKai", "Noto Sans CJK SC"');

eq("手填即时可用", P.getUiFontList(), '"LXGW WenKai", "Noto Sans CJK SC"');

eq("手填后下拉切到「自定义」", P.getUiFont(), "custom");

check("手填生效到 CSS", /LXGW WenKai/.test(cssVars.get("--font-ui") ?? ""), cssVars.get("--font-ui"));

P.setUiFontList("  Source Han Sans ,   system-ui ,sans-serif  ");

eq("逗号与空白被规范化", P.getUiFontList(), "Source Han Sans, system-ui, sans-serif");

eq("规范化可独立调用（失焦回写用）", P.normalizeFontList("a ,  b ,, c"), "a, b, c");

P.setUiFontList('Bad; { } ] ) ( : url(http://x) "Real"');

check("手填被清洗成纯字体名字符", !/[;{}()[\]:/]/.test(P.getUiFontList()), P.getUiFontList());

check("清洗后仍留下可用的字体名", /"Real"/.test(P.getUiFontList()), P.getUiFontList());

const keepBeforeCustom = P.getUiFontList();

P.setUiFontPreset("custom");

eq("选「自定义」不动配置（保持输入框内容）", P.getUiFontList(), keepBeforeCustom);

P.setUiFontList("");

await settle();

eq("清空 = 不覆盖（回落内置默认栈）", conf()["Style.DefaultUIFonts"], "");

// —— 桌面歌词字体：独立门面，不许串到正在播放页的 Style.DefaultLyricsFonts ——
P.setLyricFontPreset("sans");

P.setDesktopLyricsFontPreset("serif");

eq("桌面歌词字体写独立键", P.getDesktopLyricsFontList(), P.FONT_PRESETS.serif.css);

eq("桌面歌词字体反查预设", P.getDesktopLyricsFont(), "serif");

eq("正在播放页歌词字体保持不变", P.getLyricFontList(), P.FONT_PRESETS.sans.css);

P.setDesktopLyricsFontList('"LXGW WenKai", serif');

eq("桌面歌词手填字体独立生效", P.getDesktopLyricsFont(), "custom");

eq("手填仍不污染正在播放页字体", P.getLyricFontList(), P.FONT_PRESETS.sans.css);

// —— 桌面歌词字重：100..900，可变/静态字体共用同一个偏好值 ——
eq("桌面歌词字重默认 400", P.getDesktopLyricsWeight(), 400);

P.setDesktopLyricsWeight(637);

eq("桌面歌词字重接受任意整数", P.getDesktopLyricsWeight(), 637);

P.setDesktopLyricsWeight(99);

eq("字重下限夹到 100", P.getDesktopLyricsWeight(), 100);

P.setDesktopLyricsWeight(1000);

eq("字重上限夹到 900", P.getDesktopLyricsWeight(), 900);

await settle();

eq("字重独立落盘", conf()["DesktopLyrics.Weight"], "900");

// —— 桌面歌词描边：0..4px，0 合法，坏值回落 1 ——
eq("桌面歌词描边默认 1px", P.getDesktopLyricsBorder(), 1);

P.setDesktopLyricsBorder(9);

eq("描边上限夹到 4px", P.getDesktopLyricsBorder(), 4);

P.setDesktopLyricsBorder(-1);

eq("描边下限夹到 0px（无描边）", P.getDesktopLyricsBorder(), 0);

// —— 桌面歌词阴影：开关 + 模糊 + 透明度 + X/Y 偏移 ——
eq("阴影默认开", P.getDesktopLyricsShadow(), true);

eq("阴影模糊默认 8px", P.getDesktopLyricsShadowBlur(), 8);

eq("阴影不透明度默认 0.45", P.getDesktopLyricsShadowOpacity(), 0.45);

eq("阴影偏移默认 X=0/Y=2", [P.getDesktopLyricsShadowX(), P.getDesktopLyricsShadowY()], [0, 2]);

P.setDesktopLyricsShadow(false);

eq("阴影开关可关", P.getDesktopLyricsShadow(), false);

P.setDesktopLyricsShadowBlur(99);

eq("阴影模糊上限夹到 32px", P.getDesktopLyricsShadowBlur(), 32);

P.setDesktopLyricsShadowOpacity(9);

eq("阴影不透明度上限夹到 1", P.getDesktopLyricsShadowOpacity(), 1);

P.setDesktopLyricsShadowX(-99);

P.setDesktopLyricsShadowY(99);

eq("阴影偏移上下限夹到 ±12px", [P.getDesktopLyricsShadowX(), P.getDesktopLyricsShadowY()], [-12, 12]);

await settle();

eq("描边独立落盘", conf()["DesktopLyrics.Border"], "0");

eq("桌面歌词字体独立落盘", conf()["DesktopLyrics.Font"], '"LXGW WenKai", serif');

eq("阴影开关独立落盘", conf()["DesktopLyrics.Shadow"], "False");

eq("阴影参数独立落盘", [
  conf()["DesktopLyrics.ShadowBlur"], conf()["DesktopLyrics.ShadowOpacity"],
  conf()["DesktopLyrics.ShadowX"], conf()["DesktopLyrics.ShadowY"],
], ["32", "1", "-12", "12"]);

// ——— 配置取值 → 内部枚举（读盘方向 / 兼容旧值）———
section("读盘：配置取值 → 内部枚举");

const reload = async (o) => { seed(o); await P.loadConfig(); };

await reload({ "Style.Style": "follow-system" });

eq("follow-system → system", P.getTheme(), "system");

await reload({ "Style.Style": "neon-night" });

eq("kebab 自定义主题暂按跟随系统处理", P.getTheme(), "system");

await reload({ "Playing.Backend": "Chromium" });

eq("Chromium → Blink", P.getDecode(), "Blink");

await reload({ "Playing.Backend": "Blink" });

eq("旧值 Blink 仍认（向后兼容）", P.getDecode(), "Blink");

await reload({ "Playing.Backend": "MPVCompat" });

eq("MPVCompat → 原生兼容", P.getDecode(), "MPVCompat");

await reload({ "Playing.Backend": "Liino" });

eq("Liino → 实验性原生模式", P.getDecode(), "Liino");

await reload({ "Playing.Backend": "MPV" });

eq("MPV → 原生直出（不被默认后端顶成 Liino）", P.getDecode(), "MPV");

await reload({ "Playing.Backend": "mpv" });

eq("大小写不符的取值回落 Liino", P.getDecode(), "Liino");

await reload({ "Quality.FallbackToQMAtmos": "True" });

eq("True → rank", P.getFallbackSort(), "rank");

await reload({ "Quality.FallbackToQMAtmos": "yes" });

eq("yes 也认成 True", P.getFallbackSort(), "rank");

await reload({ "Quality.FallbackToQMAtmos": "False" });

eq("False → no-atmos", P.getFallbackSort(), "no-atmos");

await reload({ "Playing.Fade": "nonsense" });

eq("非法 fade 回落 normal", P.getFade(), "normal");

await reload({ "Playing.PrevReplay": "False" });

eq("False → previous（直接上一首）", P.getPrevBehavior(), "previous");

await reload({ "Playing.PrevReplay": "no" });

eq("no 也认成 previous", P.getPrevBehavior(), "previous");

await reload({ "Playing.PrevReplay": "True" });

eq("True → replay（重放）", P.getPrevBehavior(), "replay");

await reload({ "Playing.PrevReplay": "nonsense" });

eq("瞎写的值回落默认 replay", P.getPrevBehavior(), "replay");

await reload({ "Window.SidebarCollapsed": "True" });

eq("True → 缩回", P.getSidebarCollapsed(), true);

await reload({ "Window.SidebarCollapsed": "yes" });

eq("yes 也认成缩回", P.getSidebarCollapsed(), true);

await reload({ "Window.SidebarCollapsed": "" });

eq("空值回落展开", P.getSidebarCollapsed(), false);

await reload({ "Window.SidebarCollapsed": "False" });

eq("False → 展开", P.getSidebarCollapsed(), false);

await reload({ "Playing.AudioDevice": "" });

eq("空设备名回落 auto", P.getAudioDevice(), "auto");

await reload({ "Style.DefaultUIFonts": '"LXGW WenKai", serif' });

eq("自定义字体回显为 custom", P.getUiFont(), "custom");

P.applyFonts(); // loadConfig 只换内存快照，落到 <html> 要显式 apply（main.ts 启动时就是这么排的）

check("自定义字体照旧生效到 CSS", /LXGW WenKai/.test(cssVars.get("--font-ui") ?? ""), cssVars.get("--font-ui"));

await reload({ "Style.DefaultUIFonts": "sans" });

eq("直接写预设名也认", P.getUiFont(), "sans");

eq("预设名简写要展开成族列表（font-family: sans 是无效声明）", P.fontCssOf("sans"), P.FONT_PRESETS.sans.css);

P.applyFonts();

check("展开后 CSS 变量拿到的是族列表", /Noto Sans CJK SC/.test(cssVars.get("--font-ui") ?? ""), cssVars.get("--font-ui"));

// 背景：读盘方向 + 兜底（手改 conf 写坏值不该把界面锁死）
await reload({ "Style.Background": "custom" });

eq("custom 读回", P.getBackgroundMode(), "custom");

await reload({ "Style.Background": "off" });

eq("off 读回", P.getBackgroundMode(), "off");

await reload({ "Style.Background": "wallpaper" });

eq("瞎写的模式回落 off（与 schema 默认同一处真相）", P.getBackgroundMode(), "off");

await reload({ "Style.BackgroundImage": "  /x/bg.png  " });

eq("路径两端空白被去掉", P.getBackgroundImage(), "/x/bg.png");

await reload({ "Style.BackgroundFlow": "9999" });

eq("越界流动速度夹紧到 2", P.getBackgroundFlow(), 2);

await reload({ "Style.BackgroundFlow": "-5" });

eq("负数夹紧到 0", P.getBackgroundFlow(), 0);

await reload({ "Style.BackgroundFlow": "" });

eq("空值回落 1（不是 Number(\"\") === 0）", P.getBackgroundFlow(), 1);

await reload({ "Style.BackgroundFlow": "很快" });

eq("非数值回落 1", P.getBackgroundFlow(), 1);

await reload({ "Style.BackgroundFlow": "0" });

eq("0 是合法值（静止），不许被当成空值", P.getBackgroundFlow(), 0);

// 旧配置只有 ShowTranslation 时也能读回档位
await reload({ "Style.ShowTranslation": "False" });

eq("旧 False 读回 off", P.getLyricAux(), "off");

await reload({ "Style.ShowTranslation": "yes" });

eq("旧 yes 读回 translation", P.getLyricAux(), "translation");

await reload({ "Style.LyricAux": "瞎写", "Style.ShowTranslation": "True" });

eq("瞎写 LyricAux 回落 translation", P.getLyricAux(), "translation");

await reload({ "Style.Background": "cover", "Style.BackgroundFlow": "1", "Style.BackgroundImage": "" });

// ——— Sparkle 插件黑名单（[Sparkle] Blacklist）———
section("Sparkle 黑名单映射");

await reload({});

eq("未配置 = 不拉黑", P.getSparkleBlacklist(), []);

await reload({ "Sparkle.Blacklist": "flowscape,md3" });

eq("逗号分隔读回", P.getSparkleBlacklist(), ["flowscape", "md3"]);

await reload({ "Sparkle.Blacklist": " flowscape , md3 , flowscape " });

eq("去空格 + 去重（保序）", P.getSparkleBlacklist(), ["flowscape", "md3"]);

await reload({ "Sparkle.Blacklist": "flowscape, Flowscape, flow_scape" });

eq("非法段被丢掉（只留合法 id；大写/下划线不算插件 id）", P.getSparkleBlacklist(), ["flowscape"]);

await reload({});

P.setSparkleBlacklist(["flowscape", " flowscape ", "md3"]);

eq("写盘去重去空格", conf()["Sparkle.Blacklist"], "flowscape,md3");

P.setSparkleBlacklist([]);

eq("写空 = 取消黑名单", conf()["Sparkle.Blacklist"], "");

// ——— 重置 ———
section("重置");

await P.resetConfig();

eq("重置回到默认", [P.getTheme(), P.getDecode(), P.getFade()], ["dark", "Liino", "normal"]);

eq("背景一并回到默认（FALLBACK 里也得有这些键）",
  [P.getBackgroundMode(), P.getBackgroundImage(), P.getBackgroundFlow(), P.getBackgroundBlur(), P.getBackgroundRenderer(), P.getNpBackgroundRenderer()], ["off", "", 1, 70, "quaver", "mesh"]);

eq("重置后的落盘值", conf()["Style.Style"], "dark");

eq("黑名单随重置清空（FALLBACK 里也得有这个键）", P.getSparkleBlacklist(), []);

// ——— 切主题时 data-theme 同步 ———
section("生效链路");

P.setTheme("light");

eq("data-theme 跟随", htmlDataset.theme, "light");

P.setTheme("system"); // matchMedia 桩 matches=false → light

eq("follow-system 落到 light（桩不偏好深色）", htmlDataset.theme, "light");

P.setDecor("ssd");

check("body.ssd 跟随", bodyClasses.has("ssd"));

P.setDecor("csd");

check("切回 csd 去掉 class", !bodyClasses.has("ssd"));

// 侧栏缩回：状态挂在 body 上（shell.ts 只管按钮文案与图标，样式全按 body class 走）
P.setSidebarCollapsed(true);

check("侧栏缩回 → body.side-collapsed", bodyClasses.has("side-collapsed"));

eq("侧栏缩回写盘", conf()["Window.SidebarCollapsed"], "True");

P.setSidebarCollapsed(false);

check("展开 → 去掉 body.side-collapsed", !bodyClasses.has("side-collapsed"));

eq("展开写盘", conf()["Window.SidebarCollapsed"], "False");

// ——— 桌面端形态：preload 的同步快照（sendSync）优先于 localStorage ———
section("桌面端启动快照（quaverConfig.boot）");

{
  ls.clear();
  ls.set("quaver.conf.v1", JSON.stringify({ "Style.Style": "light" })); // 应被 boot 快照盖过
  let setCalls: Record<string, string>[] = [];
  globalThis.window.quaverConfig = {
    boot: { ok: true, dir: "/x/Quaver Music", path: "/x/Quaver Music/quaver.conf", writable: true, values: { "Style.Style": "dark", "Playing.Volume": "0.42" } },
    set: (p) => { setCalls.push(p); return Promise.resolve({ ok: true }); },
    reveal: () => Promise.resolve({ ok: true }),
  };
  const D = await import(`${OUT}.0.mjs?desktop=1`); // 新实例：模块顶层的同步装载会再跑一次
  eq("boot 快照优先于 localStorage", D.getTheme(), "dark");
  eq("音量来自 boot 快照", D.getVolume(), 0.42);
  const inf = D.configInfo();
  check("路径信息来自主进程", inf.bridged && inf.path === "/x/Quaver Music/quaver.conf", JSON.stringify(inf));
  D.setTheme("light");
  eq("有桥时写走 IPC（不再碰 localStorage）", setCalls.length, 1);
  eq("IPC patch 是 Section.Key", Object.keys(setCalls[0]), ["Style.Style"]);
  eq("写桥后 localStorage 未被改写成全量", JSON.parse(ls.get("quaver.conf.v1")!)["Style.Style"], "light");
  delete globalThis.window.quaverConfig;
}

// ——— 高频项合并落盘 ———
section("高频项（音量）合并落盘");

{
  ls.clear(); seed({});
  let calls: Record<string, string>[] = [];
  globalThis.window.quaverConfig = { boot: { ok: false }, set: (p) => { calls.push(p); return Promise.resolve({ ok: true }); } };
  const V = await import(`${OUT}.1.mjs?debounce=1`);

  for (const v of [0.1, 0.2, 0.3, 0.4, 0.5]) V.setVolume(v);
  eq("拖拽期间内存即时反映", V.getVolume(), 0.5);
  check("尚未落盘（合并在等窗口）", calls.length === 0, `calls=${calls.length}`);
  await new Promise((r) => setTimeout(r, 400));
  eq("窗口到期只写一次", calls.length, 1);
  eq("写的是最后一个值", calls[0]["Playing.Volume"], "0.5");
  check("相同值不产生写入", (V.setVolume(0.5), await new Promise((r) => setTimeout(r, 400)), calls.length === 1), `calls=${calls.length}`);
  eq("静音写入 Muted", (V.setMuted(true), await new Promise((r) => setTimeout(r, 50)), calls.at(-1)!["Playing.Muted"]), "True");
  delete globalThis.window.quaverConfig;
}

// ——— macOS 浏览器兜底：三平台统一 CSD（真正红绿灯走主进程 hiddenInset） ———
section("macOS 浏览器兜底");

{
  ls.clear();
  const realNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0 Safari/537.36" },
  });

  try {
    const M = await import(`${OUT}.2.mjs?mac=1`);
    await M.loadConfig();
    eq("浏览器 dev 在 macOS 默认 MPV（Liino 为实验性）", M.getDecode(), "MPV");
    eq("浏览器 dev 在 macOS 也默认 csd", M.getDecor(), "csd");
    check("浏览器 dev 没有壳层桥 → 不挂 mac-csd（保留自绘占位钮）", !bodyClasses.has("mac-csd"));

    seed({ "Playing.Backend": "mpv" });
    await M.loadConfig();
    eq("macOS 非法后端值回落 MPV", M.getDecode(), "MPV");
  } finally {
    if (realNavigator) Object.defineProperty(globalThis, "navigator", realNavigator);
  }
}

rmSync(OUT_DIR, { recursive: true, force: true });

console.log(`\n${fail === 0 ? "✅" : "❌"} verify-prefs-map: ${pass} passed, ${fail} failed`);

process.exit(fail === 0 ? 0 : 1);
