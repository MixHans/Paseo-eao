// Optional integration check. Usage with Playwright and its Chromium installed:
// node tests/sidebar-browser.mjs <path to the 0.22.3 desktop web bundle>
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { verifyStyles } from "./sidebar-styles.browser.mjs";
import { verifyExtensions } from "./extensions.browser.mjs";
import { verifyUsageCard } from "./sidebar-usage.browser.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const bundle = readFileSync(process.argv[2], "utf8");
// Register the Metro factories without booting Paseo or contacting a daemon.
const factories = bundle.split(/\n(?=__d\(function)/).flatMap(source => {
  const end = source.match(/\},(\d+),\[[\d,]*\]\);/);
  return end ? [source.slice(0, end.index + end[0].length)] : [];
}).join("\n");
const modules = {};
for (const file of ["shared/sidebar.ts", "client/sidebar-model.ts", "client/sidebar-status.tsx",
  "client/sidebar-meta.tsx", "client/sidebar-settings.ts", "client/sidebar-menu.tsx", "client/sidebar-usage-card.tsx",
  "client/sidebar-row.tsx", "client/sidebar-context.tsx", "client/sidebar-dialogs.tsx",
  "client/project-pinned-sidebar-view.tsx", "client/sidebar-native-drag.ts", "client/web.ts"]) {
  const source = readFileSync(new URL("../" + file, import.meta.url), "utf8");
  modules[file.split("/")[1].split(".")[0]] = ts.transpileModule(source, {
    fileName: file,
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
}

function mount({ modules, compact, dark }) {
  const React = r(46), h = React.createElement, RN = r(1660), hooks = r(760);
  const { View, Text, Pressable, TextInput, ScrollView } = RN;
  const baseTheme = dark ? r(350).darkTheme : r(350).lightTheme;
  const theme = r(3180).toPluginTheme(baseTheme);
  r(2957).applyRootUiFont(baseTheme.fontFamily.ui);
  const root = document.getElementById("root");
  root.style.backgroundColor = baseTheme.colors.surfaceSidebar;
  const log = window.events = [];
  const hosts = ["local", "remote"].map(serverId => ({ serverId, label: serverId, status: "online" }));
  const projects = ["Alpha", "Beta"].map((displayName, i) => {
    const hostId = hosts[i].serverId;
    const ref = { kind: "project", key: displayName, id: displayName, hostId };
    return { ref, hostId, displayName };
  });
  const workspace = (id, day, pin, project = projects[0]) => ({
    ref: { kind: "workspace", id, key: id, hostId: project.hostId },
    id, hostId: project.hostId, project: project.ref, projectId: project.ref.id,
    projectDisplayName: project.displayName, name: id, title: id, kind: "directory",
    branch: "feature/" + id, directory: "C:\\Example Repo\\" + id,
    indicator: "done", status: "done", pinnedAt: pin ? "2026-10-0" + day : null,
    statusEnteredAt: "2026-10-01T00:00:00.000Z", createdAt: "2026-10-0" + day,
    lastPromptAt: "2026-11-0" + (8 - day), diffStat: { additions: 17, deletions: 5 },
  });
  let data = { projects, workspaces: [
    workspace("PinA", 4, true), workspace("PinB", 3, true),
    workspace("RowA", 2), workspace("RowB", 1), { ...workspace("Hidden", 7), background: true },
    workspace("OtherA", 6, true, projects[1]), workspace("OtherB", 5, true, projects[1]),
    { ...workspace("OtherC", 2, false, projects[1]), indicator: "failed", status: "failed" },
  ] };
  const listeners = new Set();
  const source = {
    getSnapshot: () => data,
    getWorkspace: ref => data.workspaces.find(w => w.ref.key === ref.key) ?? null,
    getProject: ref => projects.find(p => p.ref.key === ref.key) ?? null,
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  const update = (id, patch) => {
    data = { ...data, workspaces: data.workspaces.map(w => w.id === id ? { ...w, ...patch } : w) };
    for (const fn of listeners) fn();
  };
  const toast = { show: (message, options) => log.push(["toast", message, options?.variant]) };
  window.paseoDesktop = {
    invoke: async command => {
      if (command !== "desktop_daemon_status") throw Error(command);
      return { serverId: "local" };
    },
    editor: {
      listTargets: async input => { log.push(["list", input]); return [{ kind: "file-manager", id: "explorer" }]; },
      openTarget: async input => { log.push(["open", input]); },
    },
  };
  Object.defineProperty(navigator, "clipboard", { value: {
    writeText: async value => { log.push(["copy", value]); },
  } });
  const api = {
    hosts: { list: async () => ({ self: { serverId: "local" } }) },
    workspaces: {
      list: async ({ filter }) => {
        const page = { entries: [{ id: "RowA", waitingOn: 2, heartbeatCount: 3,
          scripts: [{ type: "service", lifecycle: "running", scriptName: "dev" }],
          githubRuntime: { pullRequest: { url: "https://example.org/test/pull/42", state: "open", checksStatus: "success" } },
        }], pageInfo: {} };
        const feed = { filter };
        (window.feeds ??= []).push(feed);
        const subscription = {
          subscribe(observer) { feed.observer = observer; observer.snapshot(page); return () => delete feed.observer; },
          async release() { feed.released = true; },
        };
        return { ...page, subscription };
      },
      ref: ref => ({
        async setPinned(on) {
          const pinnedAt = on ? "2026-12-01" : null;
          log.push(["pin", ref.id, on]);
          if (window.fail === "pin") throw Error("test pin");
          update(ref.id, { pinnedAt });
          return { pinnedAt };
        },
        async setTitle(title) {
          log.push(["rename", ref.id, title]);
          if (window.fail === "rename") return { title: null };
          update(ref.id, { title, name: title });
          return { title };
        },
        refresh: async () => {
          const w = source.getWorkspace(ref);
          return { ...w, workspaceDirectory: w.directory, ...window.workspacePatch };
        },
        async archive() {
          log.push(["archive", ref.id]);
          return window.fail === ref.id ? { warnings: [{ message: "uncommitted changes" }] }
            : { archivedAt: "2026-12-12", workspaceId: ref.id, error: null };
        },
      }),
    },
  };
  const docs = window.docs = {};
  window.rowRenders = 0;
  const client = {
    ...hooks, usePaseo: () => api, useHosts: () => hosts, getPaseoClient: () => api,
    useWorkspace(ref, ...selectors) {
      if (ref && !selectors.length) window.rowRenders++;
      return hooks.useWorkspace(ref, ...selectors);
    },
    useRpc: contract => async input => {
      log.push([contract.name, contract.input.parse(input)]);
      if (window.fail === "rpc") throw Error("offline");
      if ("unread" in input) {
        if (window.delayRead && input.unread) await new Promise(resolve => { window.continueRead = resolve; });
        const status = input.unread ? "attention" : "done";
        const statusEnteredAt = new Date().toISOString();
        update(input.workspaceId, { status, indicator: status, statusEnteredAt });
        return contract.output.parse({ ok: true, changed: { expectedStatus: status, expectedStatusEnteredAt: statusEnteredAt,
          expectedLastUserMessageAt: input.expectedLastUserMessageAt } });
      }
      return contract.output.parse({ ok: true, verifiedDirectory: input.expectedDirectory });
    },
    useSettings(def) {
      const scope = def.scope;
      const [values, set] = React.useState(() => docs[scope] ??= def.schema.parse({}));
      const revision = React.useRef(0);
      return {
        status: "ready", values, revision: String(revision.current), saving: false,
        save: async (input, expected) => {
          if (expected !== String(revision.current) || window.fail === "save") return false;
          revision.current++;
          docs[scope] = def.schema.parse(input);
          set(docs[scope]);
          if (window.conflict) {
            window.conflict = false;
            return false; // Another writer already applied the same target.
          }
          return true;
        },
        reload: async () => {},
      };
    },
  };
  // The plugin UI shell normally needs the host's navigation and RPC providers.
  // Use RNW counterparts here. The desktop portal is the real RNW Modal.
  const Modal = ({ title, children, onOpenChange }) => h(RN.Modal, {
    visible: true, onRequestClose: () => onOpenChange(false),
  }, h(Text, null, title), children);
  Modal.Content = ScrollView;
  const icons = new Set(r(2121).LUCIDE_BASE_NAMES.split(" "));
  const ui = {
    Modal, ScrollView, SettingsCard: View, useToast: () => toast, copyText: r(2337).copyText,
    Icon: ({ name, color, size }) => {
      if (name && !icons.has(name)) throw Error("Unknown icon: " + name);
      return h(View, { testID: name, style: { width: size, height: size, backgroundColor: color } });
    },
    ProjectIcon: ({ displayName }) => h(View, null, h(Text, { style: { fontSize: 9 } }, displayName[0])),
    WorkspaceRowBadge: ({ accessibilityLabel, label }) => h(Text, { accessibilityLabel }, label),
    SettingsAction: ({ actionLabel, onPress, disabled }) =>
      h(Pressable, { onPress, disabled, accessibilityLabel: actionLabel }, h(Text, null, actionLabel)),
    SettingsInput: ({ label, initialValue, onChangeText }) =>
      h(TextInput, { accessibilityLabel: label, defaultValue: initialValue, onChangeText }),
    SettingsRow: ({ label, error }) => h(Text, null, error || label),
  };
  const dependencies = {
    "react": React, "react/jsx-runtime": r(321), "react-native": RN, zod: r(429),
    "@getpaseo/plugin": r(2122), "@getpaseo/plugin/client": client, "@getpaseo/plugin/client/ui": ui,
  };
  function load(name) {
    const key = name.split("/").at(-1);
    if (dependencies[name]) return dependencies[name];
    if (!modules[key]) throw Error(name);
    const result = dependencies[name] = {};
    Function("exports", "require", modules[key])(result, load);
    return result;
  }
  const Sidebar = load("./project-pinned-sidebar-view").ProjectPinnedSidebarView;
  const navigation = { openWorkspace: ref => log.push(["visit", ref.key]) };
  r(96).createRoot(root).render(h(hooks.PluginClientStateProvider, { source },
    h(Sidebar, { active: { workspace: null }, theme, layout: { compact }, navigation })));
}

function init() {
  window.global = window;
  window.__DEV__ = false;
  window.process = { env: { NODE_ENV: "production" } };
  const modules = {}, cache = {};
  window.__d = (fn, id, deps) => { modules[id] = { fn, deps }; };
  window.r = id => {
    if (cache[id]) return cache[id].exports;
    const m = cache[id] = { exports: {} };
    const { fn, deps } = modules[id];
    fn(globalThis, r, i => r(i).default ?? r(i), r, m, m.exports, deps);
    return m.exports;
  };
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
async function testPage(compact, check) {
  const page = await browser.newPage({ viewport: { width: compact ? 390 : 1280, height: 860 }, hasTouch: compact });
  const failures = [];
  page.setDefaultTimeout(4000);
  page.on("pageerror", error => { failures.push(error); console.error(error); });
  await page.route("**/*", route => route.abort());
  try {
    await page.setContent('<style>body{margin:0}#root{display:flex;width:348px;height:100vh}</style><div id="root"></div><div id="official"></div>');
    await page.evaluate(init);
    await page.addScriptTag({ content: factories });
    await check(page, modules);
    assert.deepEqual(failures, []);
  } catch (error) {
    console.log(await page.evaluate(() => [document.body.innerText, window.events?.slice(-5), window.docs]));
    throw error;
  } finally { await page.close(); }
}

let scenarioIndex = 0;
async function scenario(compact, dark, check) {
  await checkSuite("sidebar " + ++scenarioIndex, () => testPage(compact, async page => {
    await page.evaluate(mount, { modules, compact, dark });
    const label = text => page.locator('[aria-label="' + text + '"]').last();
    const click = text => compact ? label(text).tap() : label(text).click();
    const menu = async (...path) => {
      for (const [index, text] of path.entries()) {
        // Wait for the measured flyout before looking up a duplicate label
        // such as the "标题" option under the "标题" trigger.
        if (!compact && index && (path[index - 1] === text || path[index - 1] === "分组" && text === "项目")) {
          await page.locator('[aria-label="' + text + '"]').nth(1).waitFor();
        }
        await click(text);
      }
    };
    const saved = async (scope, key, expected) => page.waitForFunction(([scope, key, expected]) =>
      JSON.stringify(window.docs[scope][key]) === JSON.stringify(expected), [scope, key, expected]);
    const context = async name => {
      if (compact) await click(name + " 的操作");
      else await label(name).click({ button: "right" });
    };
    await label("RowA").waitFor();
    await check({ page, label, click, menu, saved, context });
  }));
}

const failures = [];
let suites = 0;
async function checkSuite(name, run) {
  if (process.argv[3] && !name.startsWith(process.argv[3])) return;
  suites++;
  try { await run(); }
  catch (error) {
    console.error("FAILED", name, error);
    failures.push(error);
  }
}
try {
  await checkSuite("settings styles", () => testPage(false, verifyStyles));
  await checkSuite("desktop usage", () => testPage(false, verifyUsageCard));
  await checkSuite("compact usage", () => testPage(true, verifyUsageCard));
  await checkSuite("extensions", () => testPage(false, verifyExtensions));
  for (const dark of [false, true]) {
    await scenario(false, dark, async ({ page, menu, label, context }) => {
      const foreground = dark ? "rgb(250, 250, 250)" : "rgb(26, 26, 30)";
      const muted = dark ? "rgb(161, 165, 164)" : "rgb(113, 113, 122)";
      const hover = dark ? "rgb(39, 42, 41)" : "rgb(244, 244, 245)";
      const text = node => node.evaluate(n => {
        const s = getComputedStyle(n);
        return [s.fontFamily, s.fontSize, s.fontWeight, s.lineHeight, s.color];
      });
      const portal = page.locator('[role="menu"]').first();
      await page.evaluate(() => r(2957).applyRootUiFont("Consolas, monospace"));
      await menu("显示偏好");
      await label("分组").hover();
      await label("不分组").waitFor();
      assert.equal(await portal.evaluate(n => !!n.closest("#root, #overlay-root")), false);
      const expected = ["Consolas, monospace", "14px", "400", "18px", foreground];
      assert.deepEqual(await text(label("分组").getByText("分组", { exact: true })), expected);
      assert.deepEqual(await text(label("不分组").getByText("不分组", { exact: true })), expected);
      const value = await text(label("分组").getByText("项目", { exact: true }));
      assert.deepEqual([...value.slice(0, 3), value[4]], [...expected.slice(0, 3), muted]);
      assert.equal(await label("分组").evaluate(n => getComputedStyle(n).backgroundColor), hover);
      const chrome = await portal.evaluate(n => {
        const s = getComputedStyle(n);
        return [s.backgroundColor, s.borderTopColor, s.boxShadow, n.offsetWidth];
      });
      assert.deepEqual(chrome, dark
        ? ["rgb(30, 33, 32)", "rgba(250, 250, 250, 0.06)", "rgba(0, 0, 0, 0.2) 0px 4px 8px 0px", 232]
        : ["rgb(250, 250, 250)", "rgba(26, 26, 30, 0.09)", "rgba(0, 0, 0, 0.04) 0px 4px 16px 0px", 232]);
      await menu("不分组");
      await context("RowA");
      await label("在文件管理器中打开").waitFor();
      assert.equal(await portal.evaluate(n => n.offsetWidth), 260);
      for (const name of ["复制路径", "在文件管理器中打开", "归档"]) {
        assert.deepEqual(await text(label(name).getByText(name, { exact: true })), expected);
        assert.equal(await label(name).locator("[data-testid]").evaluate(n => getComputedStyle(n).backgroundColor), muted);
      }
      console.log("PASS", dark ? "dark" : "light", "RNW portal, hover, submenu, value, icons, context menu", chrome);
    });
  }
  await scenario(false, false, async ({ page, label, menu, click, saved }) => {
    const preference = async (parent, choice, key, value) => {
      await menu("显示偏好", parent, choice);
      await saved("device", key, value);
    };
    const rows = () => page.locator("#root [aria-label]").evaluateAll(nodes =>
      nodes.map(n => n.ariaLabel).filter(x => /^(Pin|Row|Other|Hidden)/.test(x)));
    await preference("排序", "最近提示词", "workspaceSort", "lastPrompt");
    assert.deepEqual((await rows()).slice(0, 4), ["PinA", "PinB", "RowB", "RowA"]);
    await preference("排序", "创建时间", "workspaceSort", "created");
    assert.deepEqual((await rows()).slice(0, 4), ["PinA", "PinB", "RowA", "RowB"]);
    await preference("排序", "手动", "workspaceSort", "manual");
    await preference("分组", "状态", "groupMode", "status");
    await label("失败，收起分组").waitFor();
    await click("显示偏好");
    await label("分组").waitFor();
    assert.equal(await label("排序").count(), 0);
    await menu("分组", "不分组");
    await saved("device", "groupMode", "none");
    await preference("排序", "状态", "workspaceSort", "status");
    assert.equal((await rows())[4], "OtherC，失败");
    await preference("排序", "状态变更", "workspaceSort", "statusChange");
    await preference("标题", "分支名称", "titleSource", "branch");
    await label("feature/RowA").waitFor();
    await preference("标题", "标题", "titleSource", "title");
    await label("RowA").waitFor();
    console.log("PASS grouping, sort options, title and branch");
    const body = () => label("RowA").innerText();
    await menu("显示偏好", "显示");
    await page.evaluate(() => { window.conflict = true; });
    for (const [name, key, token] of [
      ["分支", "branch", "feature/RowA"], ["项目", "project", "Alpha"], ["主机", "host", "local"],
      ["拉取请求", "changeRequest", "42"], ["服务", "services", "dev"],
      ["等待数量", "waitingCount", "2"], ["心跳", "heartbeats", "3"],
    ]) {
      const before = await page.evaluate(k => window.docs.device.rowItems[k], key);
      assert.equal((await body()).split("\n").includes(token), before, key);
      await click(name);
      await page.waitForFunction(([k, v]) => window.docs.device.rowItems[k] !== v, [key, before]);
      assert.equal((await body()).split("\n").includes(token), !before, key);
    }
    assert.equal(await page.evaluate(() => window.docs.device.rowItems.branch), true);
    await click("差异统计");
    await saved("device", "trailing", "diff");
    assert.match(await body(), /\+17\s*-5/);
    await click("差异统计");
    await saved("device", "trailing", "none");
    assert.doesNotMatch(await body(), /\+17|Oct/);
    await click("最近活动");
    await saved("device", "trailing", "timestamp");
    assert.match(await body(), /Oct 1/);
    await menu("检查", "仅图标");
    await saved("device", "checksDisplay", "icon");
    await label("检查通过").waitFor();
    assert.doesNotMatch(await body(), /通过/);
    await menu("显示偏好", "显示", "检查", "隐藏");
    await saved("device", "checksDisplay", "none");
    assert.equal(await label("检查通过").count(), 0);
    await menu("显示偏好", "显示", "检查", "图标和文字");
    await saved("device", "checksDisplay", "iconAndText");
    assert.match(await body(), /通过/);
    console.log("PASS seven display toggles, three check modes, diff / timestamp / off");
    await menu("显示偏好", "显示后台工作区");
    await saved("device", "showBackground", true);
    await label("Hidden").waitFor();
    await page.waitForFunction(() => window.feeds.filter(f => f.observer && f.filter.includeBackground).length === 2);
    await click("显示后台工作区");
    await saved("device", "showBackground", false);
    assert.equal(await label("Hidden").count(), 0);
    await menu("项目", "Alpha");
    await saved("device", "selectedProjectKeys", ["Alpha"]);
    assert.equal(await label("OtherA").count(), 0);
    await page.waitForFunction(() => window.feeds.filter(f => f.observer && !f.filter.includeBackground).length === 1);
    await click("所有项目");
    await saved("device", "selectedProjectKeys", []);
    await label("OtherA").waitFor();
    await menu("主机", "remote");
    await saved("device", "selectedHostIds", ["remote"]);
    assert.equal(await label("RowA").count(), 0);
    await click("所有主机");
    await saved("device", "selectedHostIds", []);
    await label("RowA").waitFor();
    await menu("分组", "项目");
    await saved("device", "groupMode", "project");
    await label("Alpha，收起项目").waitFor();
    console.log("PASS background, projects and hosts, clear filters");
  });
  await scenario(false, true, async ({ page, label, menu, click, context }) => {
    const action = async (name, item) => { await context(name); await click(item); };
    const events = type => page.evaluate(t => window.events.filter(e => e[0] === t), type);
    const toast = pattern => page.waitForFunction(s => window.events.some(e => e[0] === "toast" && e[1].includes(s)), pattern);
    await action("RowA", "复制路径");
    await action("RowA", "复制分支名称");
    const copiedPath = await page.evaluate(() => r(3356).requireWorkspaceDirectory({ workspaceDirectory: "C:\\Example Repo\\RowA" }));
    assert.deepEqual(await events("copy"), [["copy", copiedPath], ["copy", "feature/RowA"]]);
    await page.evaluate(() => { window.workspacePatch = { workspaceDirectory: "c:/example repo/rowa/" }; });
    await action("RowA", "在文件管理器中打开");
    assert.deepEqual(await events("list"), [["list", {}]]);
    assert.deepEqual(await events("open"), [["open", { editorId: "explorer", workspacePath: "C:\\Example Repo\\RowA" }]]);
    await page.evaluate(() => { window.paseoDesktop.editor.openTarget = async () => { throw Error("test bridge"); }; });
    await action("RowA", "在文件管理器中打开");
    await toast("test bridge");
    assert.ok((await events("toast")).some(([, text]) =>
      text.includes("C:\\Example Repo\\RowA") && text.includes("Error: test bridge")));
    const requests = await events("open-workspace-folder");
    assert.equal(requests.length, 2);
    assert.ok(requests.every(([, input]) => input.validateWorkspaceId === "RowA" && input.expectedDirectory.endsWith("RowA")));
    await page.evaluate(() => { window.workspacePatch = { internal: true }; });
    await action("RowA", "在文件管理器中打开");
    await toast("不可用");
    assert.deepEqual(await events("open-workspace-folder"), requests);
    await page.evaluate(() => { delete window.workspacePatch; });
    await context("OtherA");
    await label("取消置顶").waitFor();
    assert.equal(await label("在文件管理器中打开").count(), 0);
    await click("关闭菜单");
    await label("取消置顶").waitFor({ state: "detached" });
    await page.evaluate(() => { delete window.paseoDesktop; });
    await action("RowA", "在文件管理器中打开");
    await toast("已在主机启动");
    assert.deepEqual(await events("open-workspace-folder"), [...requests, ["open-workspace-folder", { hostId: "local", workspaceId: "RowA" }]]);
    console.log("PASS copy both values, desktop, rejected bridge, remote hidden, RPC");
    await action("RowB", "置顶");
    await action("RowB", "取消置顶");
    assert.deepEqual(await events("pin"), [["pin", "RowB", true], ["pin", "RowB", false]]);
    await action("RowB", "标记为未读");
    await label("RowB，待查看").waitFor();
    await action("RowB，待查看", "标记为已读");
    await label("RowB").waitFor();
    await action("OtherC，失败", "标记为已读");
    await label("OtherC").waitFor();
    const marks = await events("set-workspace-read-state");
    assert.deepEqual(marks.map(([, x]) => [x.workspaceId, x.unread, x.expectedStatus]),
      [["RowB", true, "done"], ["RowB", false, "attention"], ["OtherC", false, "failed"]]);
    await action("RowA", "重命名工作区");
    await label("重命名工作区").fill("  Example  ");
    await label("重命名工作区").press("Enter");
    await label("Example").waitFor();
    assert.deepEqual(await events("rename"), [["rename", "RowA", "Example"]]);
    console.log("PASS pin, unpin, mark unread and read, clear failed, inline rename");
    await action("RowB", "选择");
    await click("退出选择");
    await action("RowB", "选择");
    await click("PinA");
    await click("批量归档");
    await label("确认归档").waitFor();
    assert.deepEqual(await events("archive"), []);
    await page.evaluate(() => { window.fail = "PinA"; });
    await click("确认归档");
    await page.getByText(/uncommitted changes/).waitFor();
    assert.deepEqual(await events("archive"), [["archive", "RowB"], ["archive", "PinA"]]);
    await page.evaluate(() => { window.fail = null; });
    await click("确认归档");
    await label("退出选择").waitFor({ state: "detached" });
    await action("Example", "归档");
    await label("确认归档").waitFor();
    await page.keyboard.press("Escape");
    assert.equal((await events("archive")).length, 3);
    await action("Example", "归档");
    await click("确认归档");
    assert.deepEqual(await events("archive"), [["archive", "RowB"], ["archive", "PinA"], ["archive", "PinA"], ["archive", "RowA"]]);
    console.log("PASS exit selection, confirmation, bulk archive warning, retry only failed, cancel and single archive");
  });
  await scenario(true, true, async ({ page, label, menu, click, saved, context }) => {
    await menu("显示偏好", "项目", "调整工作区顺序", "Alpha", "下移 PinA");
    await saved("host", "pinnedOrderByProject", { Alpha: ["PinB", "PinA"] });
    await saved("host", "workspaceOrderByProject", {});
    await menu("上移 RowB");
    await saved("host", "workspaceOrderByProject", { Alpha: ["RowB", "RowA"] });
    await saved("host", "pinnedOrderByProject", { Alpha: ["PinB", "PinA"] });
    await menu("返回", "返回", "调整项目顺序", "上移 Beta");
    await saved("host", "projectOrder", ["Beta", "Alpha"]);
    await menu("返回", "返回", "排序", "创建时间");
    await saved("device", "workspaceSort", "created");
    await menu("显示偏好", "项目", "调整工作区顺序", "Alpha", "上移 PinA");
    await saved("host", "pinnedOrderByProject", { Alpha: ["PinA", "PinB"] });
    assert.equal(await label("上移 RowB").count(), 0);
    await menu("返回", "返回", "返回");
    await page.keyboard.press("Escape");
    await context("RowA");
    await click("重命名工作区");
    await label("新名称").waitFor();
    const count = await page.evaluate(() => window.rowRenders);
    await label("新名称").fill("");
    await label("新名称").pressSequentially("Compact");
    assert.equal(await page.evaluate(() => window.rowRenders), count);
    await click("确认重命名");
    await label("Compact").waitFor();
    console.log("PASS compact touch pin, normal and project arrows, auto-sort isolation, modal rename");
  });
  await scenario(true, false, async ({ page, label, saved, click, context }) => {
    // Real touch events exercise browser scrolling and compatibility clicks as well as RNW.
    const session = await page.context().newCDPSession(page);
    const touch = (type, point) => session.send("Input.dispatchTouchEvent", {
      type, touchPoints: point ? [point] : [],
    });
    const point = async name => {
      const { x, y, width, height } = await label(name).boundingBox();
      return { x: x + width / 2, y: y + height / 2 };
    };
    const hold = async name => {
      await touch("touchStart", await point(name));
      await page.waitForFunction(key => document.querySelector('[aria-label="' + key + '"]')?.style.cursor === "grabbing", name);
    };
    const settled = () => page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))));
    const drag = async (from, to) => {
      const destination = await point(to);
      await hold(from);
      await touch("touchMove", destination);
      await touch("touchEnd");
      await settled();
    };
    await hold("PinA");
    await page.waitForTimeout(400); // Longer than the old row menu's 380ms delay.
    assert.equal(await label("复制路径").count(), 0);
    await touch("touchEnd");
    await saved("host", "pinnedOrderByProject", {});
    await hold("PinA");
    await touch("touchMove", await point("PinB"));
    await touch("touchCancel");
    await settled();
    await saved("host", "pinnedOrderByProject", {});
    await drag("PinA", "RowA");
    await saved("host", "pinnedOrderByProject", { Alpha: ["PinB", "PinA"] });
    await drag("RowB", "PinB");
    await saved("host", "workspaceOrderByProject", { Alpha: ["RowB", "RowA"] });
    await drag("Alpha，收起项目", "OtherC，失败");
    await saved("host", "projectOrder", ["Beta", "Alpha"]);
    await label("Alpha，收起项目").waitFor();
    assert.deepEqual(await page.evaluate(() => window.events), []);
    // Chrome can also dispatch the touch contextmenu after the gesture ended.
    const blocked = await label("RowA").evaluate(node => !node.dispatchEvent(new PointerEvent("contextmenu", {
      pointerType: "touch", bubbles: true, cancelable: true, button: 2,
    })));
    assert.ok(blocked);
    assert.equal(await label("复制路径").count(), 0);
    await click("RowA");
    assert.deepEqual(await page.evaluate(() => window.events), [["visit", "RowA"]]);
    await context("RowA");
    await label("复制路径").waitFor();
    console.log("PASS touch hold without menu or click, pin, normal and project drag, short tap and kebab");
  });
  await scenario(true, false, async ({ page, label, saved }) => {
    const session = await page.context().newCDPSession(page);
    await page.evaluate(() => { document.getElementById("root").style.height = "310px"; });
    const row = label("RowA");
    const { x, y } = await row.boundingBox();
    const scrollTop = () => row.evaluate(node => {
      while (node && !/auto|scroll/.test(getComputedStyle(node).overflowY)) node = node.parentElement;
      return node.scrollTop;
    });
    assert.equal(await scrollTop(), 0);
    for (const dy of [0, 30, 80]) {
      await session.send("Input.dispatchTouchEvent", {
        type: dy ? "touchMove" : "touchStart", touchPoints: [{ x: x + 80, y: y + 15 - dy }],
      });
    }
    await page.waitForTimeout(450);
    assert.ok(await scrollTop() > 0);
    assert.equal(await row.evaluate(node => node.style.cursor), "grab");
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await saved("host", "workspaceOrderByProject", {});
    assert.deepEqual(await page.evaluate(() => window.events), []);
    console.log("PASS swiping before hold scrolls without lifting or opening a row");
  });
  await scenario(false, false, async ({ page, label, click, saved, context }) => {
    const drag = async (from, to) => {
      const a = await label(from).boundingBox(), b = await label(to).boundingBox();
      const x = a.x + a.width / 2;
      await page.mouse.move(x, a.y + a.height / 2);
      await page.mouse.down();
      await page.mouse.move(x, b.y + b.height / 2, { steps: 8 });
      await page.mouse.up();
      await page.mouse.move(700, 100);
    };
    await drag("PinA", "OtherC，失败");
    await saved("host", "pinnedOrderByProject", { Alpha: ["PinB", "PinA"] });
    await saved("host", "workspaceOrderByProject", {});
    await drag("RowB", "PinB");
    await saved("host", "workspaceOrderByProject", { Alpha: ["RowB", "RowA"] });
    await saved("host", "pinnedOrderByProject", { Alpha: ["PinB", "PinA"] });
    await drag("Alpha，收起项目", "OtherC，失败");
    await saved("host", "projectOrder", ["Beta", "Alpha"]);
    await label("OtherA").focus();
    await page.keyboard.press("Space");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await saved("host", "pinnedOrderByProject", { Alpha: ["PinB", "PinA"], Beta: ["OtherB", "OtherA"] });
    assert.deepEqual(await page.evaluate(() => window.events), []);
    await context("RowA");
    await click("置顶");
    const order = () => page.locator("#root [aria-label]").evaluateAll(nodes =>
      nodes.map(n => n.ariaLabel).filter(x => /^(Pin|Row)/.test(x)));
    assert.deepEqual(await order(), ["RowA", "PinB", "PinA", "RowB"]);
    await context("PinA");
    await click("取消置顶");
    await saved("host", "pinnedOrderByProject", { Alpha: ["PinB"], Beta: ["OtherB", "OtherA"] });
    await context("PinA");
    await click("置顶");
    assert.deepEqual(await order(), ["PinA", "RowA", "PinB", "RowB"]);
    console.log("PASS mouse drag in both directions past boundaries, project drag, keyboard, new and re-pinned order");
  });
  await scenario(false, true, async ({ page, label, menu, context, click }) => {
    const failure = async value => page.evaluate(v => { window.fail = v; }, value);
    const warning = async snippet => page.waitForFunction(s =>
      window.events.some(([type, msg, variant]) => type === "toast" && msg.includes(s) && variant === "warning"), snippet);
    await page.evaluate(() => { window.delayRead = true; });
    await context("RowA");
    await click("标记为未读");
    await context("RowA，待查看");
    await click("标记为已读");
    await page.evaluate(() => window.continueRead());
    await page.waitForFunction(() => window.events.filter(e => e[0] === "set-workspace-read-state").length === 2);
    const [, [, followUp]] = await page.evaluate(() => window.events.filter(e => e[0] === "set-workspace-read-state"));
    assert.equal(followUp.expectedStatus, "attention");
    assert.equal(followUp.expectedLastUserMessageAt, "2026-11-06");
    assert.notEqual(followUp.expectedStatusEnteredAt, "2026-10-01T00:00:00.000Z");
    await label("RowA").waitFor();
    await failure("rpc");
    await context("RowB");
    await click("标记为未读");
    await warning("主机同步失败");
    await failure("pin");
    await context("RowA");
    await click("置顶");
    await warning("更新置顶状态失败");
    await failure("rename");
    await context("RowA");
    await click("重命名工作区");
    await label("重命名工作区").fill("reject");
    await label("重命名工作区").press("Enter");
    await warning("主机未确认新名称");
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw Error("denied"); }; });
    await context("RowA");
    await click("复制路径");
    await warning("复制失败");
    await failure("save");
    await menu("显示偏好", "显示后台工作区");
    await warning("撤销");
    assert.equal(await label("Hidden").count(), 0);
    console.log("PASS queued read/unread and visible errors on RPC, pin, rename, clipboard and settings rollback");
  });
} finally {
  await browser.close();
}
assert.ok(suites > 0, "No matching browser suite");
console.log("Browser suites:", suites, "passed:", suites - failures.length, "failed:", failures.length);
if (failures.length) throw new AggregateError(failures, "Browser suite failures");
