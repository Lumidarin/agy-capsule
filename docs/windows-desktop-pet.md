# Windows 桌宠原型

1. 在仓库根目录运行 `update.bat`。如果之前没安装过，运行 `install.bat`，并在 Antigravity 的插件界面启用 agy-capsule。
2. 在 Antigravity 桌面端打开一个项目和一条对话。在 agy-capsule 侧栏的 **设置 → 桌宠** 分组里打开 **Windows 桌面**。只有 Windows 桌面 App 显示这个开关。桌宠会出现在主显示器，拖住桌宠可以移动。窗口跟随 Windows 的浅色 / 深色应用主题。
3. 鼠标移到桌宠上会出现一排图标按钮（新建对话、打开对话、跟随当前对话、隐藏），气泡显示正在跟随的话题和状态。点击桌宠或「新建对话」图标展开输入框，确认显示的项目 ID，输入第一条消息并点 **新建对话**。多行输入支持 Ctrl+Enter 发送。若看不到项目 ID，先在项目内打开侧栏。如果宿主版本仍未提供项目 ID，可以在 `~/.gemini/config/config.json` 的 `sidecars["agy-capsule/agy_capsule"].projectId` 设置固定项目 ID，然后重启 Antigravity。
4. 切到其他软件或最小化 Antigravity，观察「排队中 → 正在工作 → 已完成」，然后点 **打开对话**。打开具体会话使用现有的桌面调试连接。在已有对话中打开桌宠时，它先跟随选中的对话。从桌宠发起新话题后，它会继续跟踪刚创建的会话，点 **跟随当前对话** 可切回来。
5. **隐藏** 会关闭桌宠并关掉设置。退出 Antigravity 后悬浮窗也应一起退出。

原型一次显示一条会话的总体状态。Windows 原生窗口、新建对话返回值和最小化后唤回会话都需要用实际的 Antigravity 桌面端验证。

## Gemini · Argon

Windows 桌宠默认是正常动漫身材比例的 Gemini 半身像，坐在笔记本电脑前。输入框里的像素猫不变。

[打开动作预览页](pet-preview/index.html)：在本地浏览器打开即可，不需要启动 Antigravity。每种动作都可以暂停、逐帧查看，也可以打开「对照待机」检查人物大小和桌沿位置。

![Gemini 桌宠动作预览](https://raw.githubusercontent.com/Lumidarin/agy-capsule/v2.0.0/assets/readme/gemini-pet.gif)

角色原作出自 [ZipZipPipe](https://www.bilibili.com/opus/1233069202138464289)。桌宠动画和预览动图采用 [CC BY-NC-SA 4.0](../agy-capsule/THIRD-PARTY-NOTICES.md#gemini-pets) 许可。

| 触发时机 | 动作 |
| --- | --- |
| 空闲启动、待机 | 挥手，然后呼吸、眨眼 |
| 待机时靠近或拖动 | 抬手托腮，保持这个姿势。移远后放下手，恢复待机。忙时拖动只移动窗口。 |
| 排队、等待下一步或中断 | 抬手托腮等待 |
| 等待审批 | 默认复用抬手托腮；若自定义目录提供 `approval.png` / `approval-01.png` 则优先播放 |
| 查询与思考 | 凑近看屏幕 |
| 输出回复或执行工具 | 看着屏幕交替打字，两种状态切换时接着打 |
| 完成 | 坐着后仰，一手拉住另一侧手肘伸懒腰，然后检查结果 |
| 出错 | 停下、扶额 |

内置的 `pet-assets/motion.png` 和 `motion.json` 包含七组动作，按 24 fps 播放。图集每格 192 × 208，显示为 144 × 156 逻辑像素。动作会在共用坐姿处衔接。状态连续变化时，以最新状态为准。关闭 Windows 的动画效果时只显示状态静帧。

## 自定义素材（更新不覆盖）

如需替换为自定义桌宠素材，请放到用户配置目录 `~/.gemini/config/agy-capsule/desktop-pet/`（与 `settings.json` 及输入框桌宠图片同级）。插件在线更新、`update.bat` 或卸载重装都不会覆盖该目录。放好或修改后关闭并重新打开「Windows 桌面」即可生效。

加载优先级：

1. **连续动作图集**需要同时放入 `motion.png` 和 `motion.json`，支持 24 fps 和动作之间的衔接。
2. **自定义 Pets v2 图集**先读取 `atlas.png`，再尝试 `gemini-argon-v2.png`。两者都需要 1536 × 2288 透明 PNG。
3. **自定义逐帧素材**至少需要一张可读的状态帧 PNG，如 `idle.png` 或 `running-01.png`。
4. 自定义素材缺失或无效时，使用内置连续动作图集，最后尝试内置逐帧素材。

### 连续动作图集

`motion.png` 每行 8 格，每格 192 × 208，行数按需增加，文件最大 32 MiB。从左到右、从上到下自 0 编号。把放松坐姿放在第 0 格，所有动作都从这个姿势出发，在回到它之前一帧结束。播放器会在片段结束或下一个 0 处接上最新动作。长动作可以在自然停顿处多次回到 0，缩短等待时间。

在 `motion.json` 里按播放顺序列出格号。只需提供 `idle` 就能试播，缺少的动作沿用待机。以下示例用一行图集演示打字和托腮。

```json
{
  "idle": { "frames": [0] },
  "typing": { "frames": [0, 1, 2, 1, 0, 3, 4, 3] },
  "waiting": { "frames": [0, 5, 6, 7, 6, 5], "loop": [2, 4] }
}
```

- `idle` 待机、`typing` 打字、`reading` 思考时循环。启动时 `wave` 挥手一次。完成时 `stretch` 伸懒腰，再播一次 `reading` 检查结果，最后回到待机。
- `waiting` 托腮和 `failed` 扶额需用 `loop` 指定保持姿势的区间。两个数字是 `frames` 从 0 开始的位置，包含两端，区间前后各留至少一帧起手和收手。示例会循环播放格号 6、7、6，鼠标靠近时停在格号 6。两个位置相同则定格。状态改变时播完收手动作，再接下一段。也可以给 `reading` 加上 `loop`，让她在思考时保持读屏姿势，完成后只检查一次。

## 旧版逐帧素材

没有可用图集时，仍加载输入框桌宠同款的像素角色。旧版素材由 `scripts/render-pet-assets.py` 从 `input_pet.mjs` 导出（运行方式见脚本开头）。逐帧替换规则如下；旧版画师说明见 [桌宠美术需求](./pet-art-brief.md)。

推荐放到 `~/.gemini/config/agy-capsule/desktop-pet/`（不会被更新覆盖）；开发分支调试时也可直接替换 `agy-capsule/sidecars/agy_capsule/pet-assets/` 后运行 `update.bat`。放好后关闭并重新启用桌宠。

- 使用透明 PNG，建议 160 × 160 像素。每帧使用相同画布和锚点，显示区域为 80 × 80 逻辑像素。
- 静帧命名为 `idle.png`、`running.png` 等。动画按 `running-01.png`、`running-02.png` 的顺序加载，约 12 FPS。
- 可用的状态是 `idle`、`unknown`、`queued`、`running`、`completed`、`failed`、`interrupted`，另可单独提供可选的 `approval.png` / `approval-01.png` 覆盖等待审批画面（单独放置审批图不会禁用内置或自定义连续动作图集 / Pets v2 图集）。运行、排队和等待审批动画循环，结束状态播放一遍后停住，空闲和未知状态使用静帧。
- 思考和等待下一步时使用排队动画，输出回复时使用运行动画。缺少某个状态时，会先用自定义的空闲图，再尝试内置逐帧素材。
