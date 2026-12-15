# DESIGN_BASELINE — Trellis Studio 项目视觉基线

> 提炼自 `src/renderer/index.css`、`tailwind.config.ts` 与 `docs/design/*.md`。增量 UI 开发与审查先核对以下 10 条锚点，防止视觉漂移与孤岛组件。

1. **色彩与表面层阶（OKLCH 语义 Token，严禁裸色值）**：Dark 默认画布/侧栏 `bg-background`（`#08090a`）→ 卡片/弹窗 `bg-card`（`#0f1011`）→ 浮层/菜单 `bg-popover`（`#161718`）→ 凹槽 `bg-muted`；Light 画布 `#fcfcfc` → 侧栏 `#f6f6f6` → 卡片/浮层 `#ffffff`。品牌蓝 `primary-fill`（`#0d74ce`）仅限单屏唯一主按钮、运行态与计数徽标。
2. **交互态与边界线**：Hover 用 `bg-foreground/[0.03]`（页面/卡片）、`bg-row-hover`（Rail 3%）、`bg-foreground/[0.06]`（浮层）；浮层单选用 `bg-foreground/10`（不加勾），Rail 当前聊天用 `.keycap`；严禁 `bg-secondary` 作菜单行高亮；输入框边线 `border-field-border`（3:1），键盘焦点 `focus-ring`（4:1，非蓝框），分割线统一 `0.5px`。
3. **圆角阶梯（`--radius = 8px`）**：`rounded-sm`（4px 微件）→ `rounded-md`（6px 选择器行/小头像）→ `rounded-lg`（8px 按钮/菜单项/Rail 行/中头像/设置卡片）→ `10px`（V2 浮层面板）→ `rounded-xl`（12px 菜单壳/大头像）→ `rounded-2xl`（16px 居中 `Dialog`）。
4. **字体与字号下限（桌面双密度，绝不低于 12px）**：`Inter Variable` + `Paper Mono`；列表/Rail/菜单/设置行 `12/16`（`text-xs leading-4`），表单控件/默认按钮/弹窗正文/父级标题 `14px`（`text-sm`）；严禁 `text-[Npx]`；变化数字加 `tabular-nums`，触屏输入框自动 `16px`（`pointer-coarse:text-base`）。
5. **基础间距与密度**：Rail 宽 `248px`（折叠 `48px`），分组头 `40px`，导航行 `28px`，项目/聊天行 `28–30px`，相邻组块留白 `8px`（`gap-2`），行尾操作按钮 `20px`（`size-5`、hover/focus 显现）；菜单项 `32px`；设置卡片 `SETTINGS_CARD_CLASS`（`0.5px` 分隔）；`Dialog` 内边距 `p-6`、`gap-4`。
6. **弹窗 / 抽屉 / 浮层分工**：居中表单与详情用 `Dialog`（`bg-card rounded-2xl`、`bg-overlay/90`）；侧滑/移动端底抽屉用 `Sheet`（禁用 `ui/drawer.tsx`）；破坏性二次确认用桌面 `ConfirmDialog`（`variant="danger"`）/ 聊天移动端 `AlertDialog`；全局与项目设置用全窗 `SettingsWindow`；非阻塞快选用 `Popover` / `AnimatedMenuContent`。
7. **表单控件分工**：布尔用 `Switch`、互斥列表用 `Select`（`h-10` / 紧凑弹窗 `h-9`）、文本用 `Input`/`Textarea`（必配 `<Label htmlFor>`），不引入 `Checkbox`/`RadioGroup`/`react-hook-form`。
8. **按钮主次顺序（每视图最多 1 个主按钮）**：`DialogFooter` 右对齐、**左次右主**（左 `outline`/`ghost` 取消，右 `default` 主确认或 `destructive` 危险操作，弹窗底栏主按钮 `size="sm"`）；次要按钮统一 `secondary`/`outline`（`bg-control-fill shadow-control`）；菜单危险项置底并加分割线。
9. **动效与按压纪律（60fps，必配 `motion-reduce`）**：仅主按钮有 `active:scale-[0.97]`（`150ms cubic-bezier(0.23,1,0.32,1)`），列表行/菜单/图标/Tab 严禁缩放，Hover 仅变色；退场快于进场（Dialog `200ms/140ms`，Menu `250ms/150ms`，Sheet `300ms/200ms`）；折叠展开只用 Grid `0fr ↔ 1fr`，禁用 `ease-in` 与 `transition: all`。
10. **增量复用纪律**：优先复用 `MENU_ITEM_CLASS`、`PICKER_ROW`、`SETTINGS_CARD_CLASS`、`PANEL_ICON_BUTTON_CLASS` 等共享原语；细则以 `docs/design/` 专篇为准。
