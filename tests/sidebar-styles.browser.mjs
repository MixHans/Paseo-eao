// Direct DOM comparison against the same desktop version, isolated from the app.
import assert from "node:assert/strict";

function prepare(modules) {
  const create = r(46).createElement, RN = r(1660);
  const unistyles = r(162), themes = r(350).REGISTERED_THEMES;
  unistyles.StyleSheet.configure({ themes, breakpoints: { xs: 0, md: 640 }, settings: { initialTheme: "light" } });
  const ui = {
    ScrollView: RN.ScrollView,
    // The public wrapper (2288) would otherwise read real project state.
    ProjectIcon: ({ size }) => create(r(2293).ProjectIconView, {
      initial: "P", projectViewKey: "example", size, textStyle: { fontSize: 9, fontWeight: "600" },
    }),
    Icon: ({ name, size, color }) => create(r({
      ChevronRight: 1521, Check: 1191, Folder: 2305, Copy: 2620, Circle: 3789,
    }[name]).default, { size, color }),
  };
  const shared = {
    react: r(46), "react/jsx-runtime": r(321), "react-native": RN,
    "@getpaseo/plugin/client": { useProject: () => "项目A" }, "@getpaseo/plugin/client/ui": ui,
  };
  function load() {
    const instances = { ...shared };
    function req(name) {
      if (instances[name]) return instances[name];
      const source = modules[name.split("/").at(-1)];
      if (!source) throw Error("Unexpected module " + name);
      const exports = instances[name] = {};
      Function("exports", "require", source)(exports, req);
      return exports;
    }
    return { Menu: req("./sidebar-menu").SidebarMenu, palette: req("./sidebar-status").sidebarPalette };
  }
  const lib = load();
  const plugin = r(96).createRoot(document.querySelector("#root"));
  const reference = r(96).createRoot(document.querySelector("#official"));
  const context = {
    presentation: "popover", open: true, anchorRect: { x: 60, y: 26, width: 20, height: 6 },
    triggerRef: { current: null }, setOpen() {}, path: [], prunePages() {}, openSub() {}, closeSub() {}, selectItem() {},
  };
  const items = [
    { label: "分组", value: "项目", children: [
      { label: "项目", icon: "Folder", checked: true, run() {} },
      { label: "状态", icon: "Circle", checked: false, run() {} },
    ] },
    null,
    { label: "项目A", project: { key: "P" }, checked: true, run() {} },
    { label: "复制路径", icon: "Copy", run() {} },
    { label: "禁用项", disabled: true, run() {} },
  ];
  window.render = ({ name, custom, compare = true }) => {
    unistyles.UnistylesRuntime.setTheme(name);
    r(2957).applyRootUiFont(custom ? '"Consolas", monospace' : r(350).DEFAULT_UI_FONT_STACK);
    const theme = r(3180).toPluginTheme(themes[name]);
    plugin.render(create(lib.Menu, {
      items, anchor: { x: 490, y: 28 }, theme, palette: lib.palette(theme), touch: false,
      preferences: true, title: "显示", close() {},
    }));
    if (!compare) return reference.render(null);
    const { MenuItem, MenuSeparator } = r(1190);
    const surface = create(r(806).MenuSurface, { width: 232, testID: "official-menu" },
      create(r(1525).MenuSubTrigger, { id: "grouping", value: "项目" }, "分组"),
      create(MenuSeparator),
      create(MenuItem, { selected: true, leading: create(r(2293).ProjectIconView, {
        projectViewKey: "example", initial: "P", size: 14, textStyle: { fontSize: 8 },
      }) }, "项目A"),
      create(MenuItem, { leading: create(ui.Icon, { name: "Copy", size: 14, color: theme.colors.foregroundMuted }) }, "复制路径"),
      create(MenuItem, { disabled: true }, "禁用项"),
    );
    reference.render(create(r(1223).ActionRegistryProvider, {
      actions: {}, scopes: { activate: () => ({ release() {} }) },
    }, create(r(796).MenuContextProvider, { value: context }, surface)));
  };
  window.snapshot = () => [...document.querySelectorAll('[role="menuitem"]')].map(row => {
    const surface = row.closest('[role="menu"], [data-menu-surface]');
    const style = getComputedStyle(surface), line = getComputedStyle(row);
    const left = row.getBoundingClientRect().left;
    return {
      official: !!row.closest("#overlay-root"),
      offsets: [...row.querySelectorAll("[dir=auto],svg")].map(n => Math.round(n.getBoundingClientRect().left - left)),
      dimensions: [row.offsetHeight, line.backgroundColor, line.opacity],
      children: [...row.querySelectorAll("[dir=auto]")].map(text => {
        const css = getComputedStyle(text);
        return [text.textContent, css.fontFamily, css.fontSize, css.fontWeight, css.color, css.lineHeight];
      }),
      icons: [...row.querySelectorAll("svg")].map(n => [n.getAttribute("width"), n.getAttribute("stroke")]),
      menu: [style.backgroundColor, style.borderColor, style.boxShadow],
    };
  });
}

export async function verifyStyles(page, modules) {
  await page.evaluate(prepare, modules);
  const mount = async options => {
    await page.evaluate(args => render(args), options);
    await page.waitForTimeout(300); // Both sides animate their mounted surfaces.
    return page.evaluate(() => snapshot());
  };
  const base = ["light", "dark"];
  for (const name of [...base, "darkZinc", "darkMidnight", "darkClaude", "darkGhostty", "darkNikus", "darkPureBlack"]) {
    const rows = await mount({ name, custom: base.includes(name) });
    const comparable = official => rows.filter(r => r.official === official).map(({ official, ...data }) => data);
    const plugin = comparable(false);
    assert.equal(plugin.length, 4);
    assert.deepEqual(plugin, comparable(true));
    console.log(name, "menu styles match", plugin[0].menu.join(" / "));
  }
  for (const name of base) {
    await mount({ name, compare: false });
    await page.getByRole("menuitem", { name: "分组", exact: true }).hover();
    const child = page.getByRole("menuitem", { name: "项目", exact: true });
    await child.waitFor({ timeout: 2000 });
    await child.hover();
    const rows = await page.evaluate(() => snapshot());
    const expected = name === "light" ? "rgb(244, 244, 245)" : "rgb(39, 42, 41)";
    const choice = rows.at(-2);
    assert.equal(rows[0].dimensions[1], expected);
    assert.equal(choice.dimensions[1], expected);
    assert.equal(choice.children[0][1], rows[0].children[0][1]);
    assert.equal(choice.children[0][5], "18px");
    assert.deepEqual(choice.icons[1], ["16", choice.icons[0][1]]);
    await page.mouse.move(20, 20);
    console.log(name, "submenu active and hover colors match");
  }
}
