import assert from "node:assert/strict";

// Use the bundle's RN Web renderer and Animated implementation. Overriding
// Platform.OS exercises the drawer branch without connecting to a live host.
function mountUsage({ source, scenarios }) {
  const react = r(46), h = react.createElement;
  const { Animated, Pressable, Text, View } = r(1660);
  const rows = [
    {
      target: "codex", label: "Codex", status: "available", primaryPct: 51, summaryText: "5h 13% · 7d 51%",
      bars: [
        { label: "5h", pct: 13, resetText: "今天 17:10（2h30m后）" },
        { label: "7d", pct: 51, resetText: "12-28 10:16（5d后）" },
      ],
      resetLines: ["5h 13% · 重置 今天 17:10（2h30m后）", "7d 51% · 重置 12-28 10:16（5d后）"],
    },
    { target: "antigravity", label: "Antigravity", status: "not_logged_in", primaryPct: null, summaryText: "未登录" },
  ];
  const root = document.querySelector("#root");
  Object.assign(root.style, { flexDirection: "column", width: "100%" });
  window.events = [];
  for (const { id, os, width, dark } of scenarios) {
    const slot = document.createElement("section");
    slot.id = id;
    Object.assign(slot.style, { width: width + "px", marginTop: "72px" });
    root.appendChild(slot);
    const theme = r(3180).toPluginTheme(dark ? r(350).darkTheme : r(350).lightTheme);
    slot.style.backgroundColor = theme.colors.surface0;
    const deps = {
      react, "react/jsx-runtime": r(321), "react-native": { Animated, Pressable, Text, View, Platform: { OS: os } },
      "../shared/cli": { getCliUsage: {} },
      "./query-keys": { queryKey: (...parts) => parts, usageGeneration: () => 0 },
      "@getpaseo/plugin/client": { useRpc: () => () => { throw Error("Unexpected RPC"); } },
      "@getpaseo/plugin/client/ui": {
        Icon: ({ size }) => h(View, { style: { width: size, height: size } }), useToast: () => ({}),
      },
      "@tanstack/react-query": {
        useQueryClient: () => ({}), useQuery: () => ({ data: { rows }, isFetching: false }),
        useMutation: () => ({ isPending: false, mutate: () => window.events.push(id) }),
      },
    };
    const plugin = {};
    Function("exports", "require", source)(plugin, name => deps[name]);
    r(96).createRoot(slot).render(h(plugin.SidebarUsageCard, { theme, host: { id } }));
  }
}

export async function verifyUsageCard(page, modules) {
  // testPage enables Playwright touch input only in its 390px viewport.
  const touch = page.viewportSize().width === 390;
  const scenarios = touch
    ? [{ id: "android", os: "android", width: 390 }, { id: "ios", os: "ios", width: 320, dark: true }]
    : [{ id: "light", os: "web", width: 348 }, { id: "dark", os: "web", width: 348, dark: true }];
  await page.evaluate(mountUsage, { source: modules["sidebar-usage-card"], scenarios });
  for (const { id } of scenarios) {
    const slot = page.locator("#" + id);
    const row = slot.getByLabel("Codex 额度详情");
    const refresh = slot.getByLabel("刷新额度");
    await row.waitFor();
    const styles = await row.evaluate(el => {
      const group = el.parentElement;
      const wrapper = group.parentElement;
      const outer = wrapper.parentElement;
      const box = getComputedStyle(wrapper), parent = getComputedStyle(outer);
      return {
        border: box.borderWidth, radius: box.borderRadius, padding: box.padding, outerPadding: parent.padding,
        background: box.backgroundColor, gap: getComputedStyle(group).gap,
        barHeight: el.lastElementChild.firstElementChild.offsetHeight,
      };
    });
    const button = await refresh.boundingBox();
    assert.deepEqual([button.width, button.height], touch ? [40, 40] : [28, 28]);
    assert.equal(styles.barHeight, 7);
    assert.equal(styles.gap, touch ? "12px" : "10px");
    const original = await slot.boundingBox();
    if (touch) {
      assert.deepEqual([styles.border, styles.radius, styles.outerPadding, styles.background],
        ["0px", "0px", "10px 16px", "rgba(0, 0, 0, 0)"]);
      await row.tap();
      const first = slot.getByText("5h 13% · 重置 今天 17:10（2h30m后）", { exact: true });
      const second = slot.getByText("7d 51% · 重置 12-28 10:16（5d后）", { exact: true });
      await first.waitFor();
      await second.waitFor();
      const expanded = await slot.boundingBox();
      const top = await first.boundingBox(), bottom = await second.boundingBox();
      assert.ok(expanded.height > original.height && top.y >= original.y + original.height - 10);
      assert.ok(top.y + top.height <= bottom.y && bottom.y + bottom.height <= expanded.y + expanded.height);
      assert.equal(await slot.evaluate(el => [...el.querySelectorAll("*")].some(
        node => getComputedStyle(node).position === "absolute")), false);
      const other = slot.getByLabel("Antigravity 额度详情");
      await other.tap();
      await slot.getByText("Antigravity：未登录").waitFor();
      await other.tap();
      await slot.getByText("Antigravity：未登录").waitFor({ state: "detached" });
      assert.equal((await slot.boundingBox()).height, original.height);
      await refresh.tap();
    } else {
      assert.deepEqual([styles.border, styles.radius, styles.padding], ["1px", "8px", "8px 10px"]);
      const tooltip = slot.getByText("5h 13% · 重置 今天 17:10（2h30m后）");
      await row.hover();
      await tooltip.waitFor();
      assert.ok((await tooltip.boundingBox()).y < original.y);
      await row.click();
      await page.mouse.move(0, 0);
      assert.ok(await tooltip.isVisible());
      assert.equal((await slot.boundingBox()).height, original.height);
      await row.click();
      await page.mouse.move(0, 0);
      await tooltip.waitFor({ state: "detached" });
      await refresh.click();
    }
    console.log(id, "usage card layout and interactions passed");
  }
  assert.deepEqual(await page.evaluate(() => window.events), scenarios.map(s => s.id));
}
