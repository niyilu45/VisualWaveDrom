# 用 AI 生成 VisualWaveDrom 波形

这里提供给 AI 阅读的技能文件，以及可以直接试用的波形 JSON。不需要给 VisualWaveDrom 安装插件，也不会自动连接 AI 服务；由你使用的 AI 根据需求生成数据，再用本工具检查、编辑和保存。

## 1. 文件在哪里

```text
AiSkill/
  ReadMe.md
  visualwavedrom-waveforms/
    SKILL.md
    assets/
      request-ack.json
      data-gap.json
```

- [SKILL.md](visualwavedrom-waveforms/SKILL.md)：给 AI 的生成约束，包括列边界、数据标签、连接线、参数及采样导入预设。
- [request-ack.json](visualwavedrom-waveforms/assets/request-ack.json)：12 cycle 请求/应答图，含分组、2 cycle 连接和多行数据标签。
- [data-gap.json](visualwavedrom-waveforms/assets/data-gap.json)：用 `|` 省略等差数据，在时延检查中补出缺项。

只分享技能时，发送整个 `visualwavedrom-waveforms` 文件夹，保留相对位置。它不含你的个人波形库和本机路径。

## 2. 让你的 AI 读取技能

### AI 能访问本地文件

把下面这段发给 AI，将“工具目录”替换为你的实际位置：

```text
请先读取“工具目录/AiSkill/visualwavedrom-waveforms/SKILL.md”，
按该文件的规则，把下面的需求生成为 VisualWaveDrom 单图 JSON。
有必要时参考同目录 assets 中的示例。
请新建 output/request.json，不覆盖我已有的文件或波形库。
```

输出位置由你指定，不必放在 `Wave` 目录。`Wave` 保存的是正式波形库，不是放一个普通 JSON 就会自动出现在目录中。

### AI 只能聊天、不能读取本地文件

将 `SKILL.md` 作为附件发给它，或者把文件全文粘贴到对话中，再追加你的需求。需要参考例子时一并发送对应 JSON。AI 返回 JSON 后，按第 4 节导入。

### AI 工具原生支持 Skills

将整个 `visualwavedrom-waveforms` 文件夹放入该 AI 工具支持的技能目录，或通过它的导入功能添加。不同工具的目录、启用方式不完全相同，以该工具说明为准。

例如使用本机 Codex 的个人技能目录时，可将该文件夹放在 `~/.codex/skills/` 下，并在新会话中用 `$visualwavedrom-waveforms` 加上需求调用。无论是否安装，显式要求 AI 读取本项目的 `SKILL.md` 都是一个不依赖自动识别的入口。

## 3. 怎样描述需求

尽量写清楚“哪个 cycle 发生什么”，而不只是“画一个通信时序”。默认从 cycle 0 编号；推荐使用 `[开始, 结束)` 描述保持范围，结束时刻不包含在区间中。

### 示例 A：从零生成请求应答图

```text
使用 visualwavedrom-waveforms 技能，新建 request.json。
标题：请求与应答时序。显示 cycle 0～11，共 12 cycle，每列 1 cycle。
信号顺序为 clk、rst_n、req、ack、data。
clk 为正沿时钟；rst_n 在 cycle 0、1 为低，cycle 2 起为高。
req 初始为低，在 [3, 8) 为高，其余为低。
ack 初始为低，在 [5, 8) 为高，其余为低。
data 在 [3, 8) 是同一个数据段，文字分两行：D0 和 0x2A；其余为未知。
req 和 ack 放进“接口/控制”分组，data 放进“接口”分组。
从 req 的 cycle 3 边界连到 ack 的 cycle 5 边界，终点箭头，标签 delay=2。
整张图下方加两行说明。不要创建参数表，不要覆盖现有波形库。
请检查列数、标签绑定和连接端点，并输出完整 JSON。
```

这个需求的参考结果就是 [request-ack.json](visualwavedrom-waveforms/assets/request-ack.json)。

### 示例 B：修改已有波形

把原图导出的 JSON 附上，再要求：

```text
使用该技能修改附件图，另存 request-v2.json。
将 ack 的有效区间从 [5, 8) 改为 [6, 8)，连接终点移到 cycle 6，标签改成 delay=3。
保留其他波形、分组、数据文字、说明和已有连接标签位置。
列出本次修改，不要重新设计整张图，不要直接改写 SQLite 库。
```

优先提供实际 JSON，而不只给截图：截图无法完整保留分组、端点和可编辑数据。也可以附截图说明预期外观。

### 示例 C：生成参数化标签

```text
请按本技能生成一张参数化时序图，参数 N=16、delay=2。
在数据标签中使用 x{$N - 2:noTrans}，图上显示 xN-2，时延检查使用 x14。
连接标签使用 delay={$delay}。
同时给出需要建立的参数表 name/val/description 清单和链接操作。
不要把参数表达式写进 wave 字符串，也不要声称单图 JSON 已经建立了参数表。
```

先在参数目录创建或使用已有参数表，再在目标图 **链接参数表 → 勾选表 → 应用**。参数化 JSON 本身不会附带完整参数表。操作演示见[快速上手中的参数引用](../QuickStart.md#parameter-labels)。

### 示例 D：由真实文件生成采样波形

```text
按本技能生成“导入波形数据预设集合”的预设 JSON，不是单图 JSON。
数据根目录中有 raw.txt，只有一列实数，没有序号，从 cycle 0 开始每行一个值。
导入信号名 raw，再生成名为 power 的公式波形，cycle0 公式为 {raw} * {raw}。
不要虚构数据；告诉我数据目录、预设文件各填在哪里。
```

有 CSV、复数、离散序号时，附上脱敏后的前几行并说明单位；筛选哪些列、第一列是否为序号，都要核对预览。更多格式见[数据文件与预设示例](../QuickStart.md#import-sample-files)。公式变量 `{raw}` 与标签参数 `{$N}` 是两套不同语法。

## 4. 把生成结果放进工具

### 单张波形 JSON

1. 正常启动本工具。为了保留已有内容，先在波形目录点 **新增波形图**，再点这张新图的 **编辑**。
2. 功能菜单点 **显示 JSON**；代码框默认可能隐藏。
3. 选择 JSON 的 **完整** 视图；如果只读，按界面提示解锁。粘贴前可临时关闭 **Vim 模式**，避免代码区仍处于普通模式。不要在“摘要”或“窗口”视图中粘贴整张图。
4. 在代码编辑区全选，只替换这张新图的 JSON 为 AI 生成的完整对象。不要连同 Markdown 的三反引号一起粘贴。
5. 检查图标题、列号、数据文字和连接；有语法错误时根据行号处的红叉修正。可点击格式化整理缩进。
6. 检查满意后点击 **保存波形库**；需要独立副本时使用 **波形库另存为**。

有多张 JSON 时分别新增图，逐张替换代码。**导入波形库** 用于 SQLite 库，不是单图 JSON 的入口。JSON 面板中的 **导出** 可以取得当前图的 JSON，供下一轮 AI 修改。

### 批量数据导入预设 JSON

打开目标图的 **导入波形数据预设集合**，填真实数据所在目录，选择 AI 生成的预设，点 **搜索数据**，核对文件、信号和解析预览后再 **确定导入**。最后保存波形库。

不要将预设 JSON 粘贴进主图代码区：预设顶层是 `paths`，单图顶层是 `signal`，用途不同。

## 5. 怎样确认生成正确

| 核对项 | 看什么 |
| --- | --- |
| cycle 编号 | 0～11 是 12 cycle，不是 11；事件发生在列边界 |
| 数据与标签 | `4444` 是四个数据格；`4...` 才是一个保持四列的数据段 |
| 连接 | 两端落在要求的行、边界，箭头方向和标签时延一致 |
| 参数 | 已链接正确参数表并应用；未解析参数不要当成 0 |
| 说明 | 使用整张图的 `description`，不是每行自动加说明 |
| `\|` 省略 | 到时延检查中验证；展开属于推断，不等于真实测量数据 |
| 保存 | 能看到图不代表已正式落盘；确认后保存波形库 |

例如 [data-gap.json](visualwavedrom-waveforms/assets/data-gap.json) 在时延检查中应显示 `1、3、5、7、9`，连接跨度为 4 cycle。普通图仍保留原来的省略写法。

AI 生成后仍需结合真实协议和原始数据审阅。让 AI 明确说明做了静态检查还是实际渲染检查；不要把未经验证的示意图当作真实采集数据或正确性证明。

更多操作：[快速上手](../QuickStart.md) · [完整使用说明](../ReadMe.md)。
