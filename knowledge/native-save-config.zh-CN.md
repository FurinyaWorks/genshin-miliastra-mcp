# 局内存档 GIL 离线读回

源基线 `FurinyaWorks/genshin-miliastra-mcp@59c576e41632a6bf6781bbca83a676d0da0374ec`。本工具从 GIL 副本读取配置。适用的验收层级是离线声明、库注册和节点定义一致性。已注册布局随 MODE 整图保留的官方导入记录见下文。工具修改后的副本导入、运行、容量测量和跨实例持久性仍需独立实测。

## 调用

在已运行 `npm ci` 的仓库根目录执行。集成的 MCP 工具接收相同参数，见 `scene_inspect_save_config` 和 `scene_validate_save_config`。

```sh
MILIASTRA_ALLOW_LIVE_WRITE=0 node --input-type=module <<'JS'
import {inspectSaveConfig,validateSaveConfig} from './src/scene/save-config.mjs';
const mapPath='knowledge/samples/gil/mhg6ak9g62oy_字典与结构体.gil';
console.log(inspectSaveConfig({mapPath}));
console.log(validateSaveConfig({mapPath,expected:{structures:[],template:null}}));
JS
```

可将 `expected` 替换为以下声明。结构体名称按集合比较，成员按顺序比较。在核验增量版本时，为完整的成员列表填写旧版已读回的 `memberId`，并在对应结构体上填写旧版的 `structId` 和 `internalId`。新增成员的 `memberId` 可省略。三个 ID 均使用同一实验关卡的读回值。当前仍可用这个声明定位缺失的模板或未知的列表上限。

```json
{
  "structures": [{
    "name": "STH_EXP_SAVE_ROW",
    "fields": [
      {"name":"schema","type":"整数","default":0},
      {"name":"token","type":"整数","default":0},
      {"name":"flag","type":"布尔值","default":false},
      {"name":"label","type":"字符串","default":""},
      {"name":"samples","type":"整数列表","default":[0,0],"innerLength":2}
    ]
  }],
  "template": {"name":"STH_EXP_SAVE_V1","enabled":true,"entries":[{"structure":"STH_EXP_SAVE_ROW","outerLength":1}]}
}
```

- `inspectSaveConfig` 核对 GIL 文件种类 `2`，读取地图标识、`f10.f6` 双镜像结构体、配置 ID、内部索引、成员 ID 和类型。默认值当前解码 GUID、整数、布尔值、浮点数、字符串和整数列表的已知载荷形态。其余类型或未识别值标作 `unknown`。整数列表可读回 `encodedDefaultLength`，平台 `innerLength` 仍待实测。
- `libraryRegistered` 表示该配置 ID 的 `f6` 库条目是否注册。国服 7.2 局内存档结构体使用 `33` 类页签和 `4600` 条目。无该区或无法读取返回 `null`。`nodeReferences` 给出结构体 ID 同时匹配 `f10.f2` 内角色链接和引脚类型的所有定义 ID，`nodeReferencesByGraphType` 按图类型提供同一证据。国服 7.2 声明校验只要求 `20000` 服务器图的拼装、拆分和修改三种定义各自唯一。
- 模板区没有模板记录时返回 `templateStatus: "absent"`。模板 ID、名称可读时返回 `"observed"`，并通过 `f6` 中类型 `31` 页签的 `4400` 条目核对注册。遇到无法读回的记录、未知布局，或没有模板记录却存在 `4400` 注册时，返回 `"unknown"`，可读记录仍保留在 `templates`。具名模板可声明 `expected.template.name` 和可选 `templateId`，用于核对身份、名称和注册。国服 7.2 中有且仅有一个已注册的模板、并且只有见证的单槽（固定槽键 SSOT `nativeSaveSlotKey = '1_chip_1'`）时，可以核验 `enabled`、`slotKey`、`entries` 与可选 `totalIntCapacity`。未绑定的槽对应空数组；已绑定的槽支持传统单整数结构（`typeId = 3`，`outerLength ∈ [1, 2]`）以及单整数列表结构（`typeId = 8`，`1 <= innerLength <= 100`，`1 <= outerLength <= 200`，例如 `RunSave { data: int[100] }`，并返回 `totalIntCapacity = outerLength × innerLength`），返回结构体名称、`structId` 和 `outerLength`。其他布局的开关、条目和运行时玩家变量仍待取证。
- 国服 7.2 的只读入口另支持同一首槽形态绑定「两个整数、一个整数列表」的结构。已见外层长度为 `1`、`2`、`106`、`107`，三个默认值须可读，整数列表默认载荷须含两个元素，注册与服务器节点仍按已有规则核验。官方实验结构 `LabRunState` 的成员为 `hp=0`、`schemaVersion=0`、`deck=[0,0]`。未绑定样本 `14c9d3128454` 的列表载荷只记录 packed 默认元素，声明中的平台 `innerLength` 仍为 `unknown`。多成员混合槽的配置写入、玩家图编译与旧档恢复保持现有门槛（不纳入单整数列表写入通道）。
- 对比同一实验关卡连续导出时，查看 `evidence.saveLibrary`。它记录根字段 `f31` 的有无，每个 `f31` 与 `f31.f1` 完整 wire 字段的 SHA-256，以及其直接子字段的编号、线型和次数。`fields: null` 表示对应载荷无法解析为 Protobuf 字段。遇到无法读取或重复的 `f31`，`templateRecordCount` 为 `null`，仍可核对独立可读的结构体证据。指纹变化只表明字节变化。
- 国服 7.2 同一实验关卡的两次官档（`df15622a4b0f`、`33e5088f661a`）具有相同的模板记录 `f31.f1`。后件另有两条长度定界的试玩临时数据记录 `f31.f3`。`scene_inspect_save_config` 和 `scene_validate_save_config` 仍可回读唯一模板及其已知单槽。试玩记录只计入外层 wire 指纹与形状，内部值和试玩持久性仍为 `unknown`。容量匹配仍核对完整 `f31`，副本写入仍要求原先见证的单记录形态。
- `issues` 中的 `UNSUPPORTED_STRUCTURE_RECORD` 可附带 `structureRecord`。当原生结构体的配置 ID 和双镜像已能解码，但外层或镜像校验失败时，记录 `structId`、失败的校验项 `conflicts`，以及 `internalId` 和 `memberCount` 的外层值与两份镜像值。存储的整数按原值返回十进制字符串，缺少的外层字段为 `null`，镜像成员数是读取到的条目数。`libraryRegistered` 按同一配置 ID 核对相应版本的库注册，无法读取时为 `null`。这些字段用于排查候选和采集后续对照，结构体校验仍为 `unknown`。
- `validateSaveConfig` 逐项返回 `verified`、`mismatch` 或 `unknown`。每个声明的结构体还须有库注册和三个各自唯一的结构体节点定义。任何已知不符时总状态为 `mismatch`，其余无法核对的声明为 `unknown`。`verified` 只覆盖调用的 GIL 与声明。`evidence.fileSha256` 是读取时的文件哈希，`officialImport` 与 `persistence` 为 `unknown`。
- 声明校验拒绝未知字段类型、重复结构体名称或 ID、重复成员名称、错误默认值及超过已声明内层长度的默认列表。采用公开的结构体成员数 `50`、模板结构体条目数 `100`、外层长 `200`。参考 [编辑项范围限制](https://act.mihoyo.com/ys/ugc/tutorial/detail/mh74ae9fsg8i)。

### 已公开的结构配置限额

`inspectSaveConfig` 和 `validateSaveConfig` 返回独立的 `configurationLimits`。国服 `CNRELWin7.2.0` 的检查项为 `structureCount`（普通和原生结构体合计 `999`）、`templateCount`（`10`）、`membersPerStructure`（单结构体 `50`）、`structuresPerTemplate`（单模板 `100`）和 `outerLength`（单条保存列表 `200`）。[编辑项范围限制](https://act.mihoyo.com/ys/ugc/tutorial/detail/mh74ae9fsg8i) · [局内存档列表、长度与截断](https://act.mihoyo.com/ys/ugc/tutorial/detail/mhzcw29qjjma)

`observed` 是完整可核对的数值，`knownLowerBound` 是可确认的下界。只有完整可读的空容器才返回总数 `0`。模板数量结合可读身份和 `4400` 注册，原生结构体的成员数量结合两份镜像及其成员计数。普通结构体计入总数，其成员的兼容布局尚待更多国服 7.2 样本确认。已识别的唯一首槽绑定可以报告其外层长度，未知多槽配置的总条目数保持 `unknown`。该版本之外的计数证据保持 `unknown`。

`exceeds-limit` 表示至少有一条已证实的超限，其他项可同时为 `unknown`。`within-limit` 只在对应范围完整可读时返回。该字段独立于声明匹配的 `validateSaveConfig.status` 和数据量的 `capacity`。两个官方单槽对照分别读回外层长度 `1` 和 `2`，边界与超限来自隔离夹具。缺少图资源库 `f10` 时，检查工具保留可独立读取的限额，声明校验和写入拒绝该文件并返回 `INVALID_GIL`。写入沿用下节的单槽限制。

### 已归档的面板容量读数

`scene_inspect_save_config` 和 `scene_validate_save_config` 对国服 `CNRELWin7.2.0`、容器 schema `1` 的 GIL 进行精确匹配，输入须有一个可识别的已注册模板和完整的结构体注册。比较范围包含完整 `f31`、除图记录列表 `f1` 外的 `f10` 原始字段，以及 `f6` 类别 `31` 和 `33` 的原生库注册页签。命中固定配置时，`capacity.status` 为 `measured-profile`，`observedUsage` 是对应的官方编辑器历史读数。`documentedLimit` 为 `10000`，`unit` 为 `null`。[官方编辑项范围](https://act.mihoyo.com/ys/ugc/tutorial/detail/mh74ae9fsg8i) · [局内存档指南](https://act.mihoyo.com/ys/ugc/tutorial/detail/mhzcw29qjjma)

| 归档配置 | 官方面板 | 官方 GIL SHA-256 |
| --- | --- | --- |
| 启用，单个未绑定占位槽 | `0/10000` | `c8617e61acb6b10412e8380c3fa48a5d6a5adc0c36f37bf106f3b5193af53775` |
| 关闭，同一未绑定占位槽 | `0/10000` | `0710fd0eed3f2e330c5093d3185a9192237be91e460f0056d940877515e64c2a` |
| 关闭，已创建结构但占位槽仍未绑定 | `0/10000` | `52670e81ea70ee62bf2e13d9d4b5639f38a793c2e522ec8674f0ae441998a5a6` |
| 关闭，单槽已绑定一个整数成员的结构，外长度 1 | `42/10000` | `ba68cedca8594d7cf82c79a6464d043ab457d1e2f4479d5af603fbd65decb042` |
| 启用，单槽绑定一个整数成员的结构，外长度 1 | `42/10000` | `79bcaed3d5f122d39d85affe63fe970424b1a8361716d6df9adc64cc006d479e` |
| 启用，同一结构和槽，外长度 2 | `84/10000` | `f22380868803fd4b0fa1bea54ec73f0956dff8210aba9adf01dfc301ebefb6fa` |
| 启用，单槽绑定 `LabRunState`，外长度 1 | `94/10000` | `156856dd0fdea61864ad50f7fdce6887589058991d9b1ee38a6c0c21ce47e49b` |
| 启用，同一 `LabRunState` 和槽，外长度 2 | `188/10000` | `374f871e1c9fe7253d74fd69e66d9c4204784384b9773c2869ce535bf2e192ea` |
| 启用，同一 `LabRunState` 和槽，外长度 106 | `9964/10000` | `dcdfb3469ea66648a1d330fbc7a2fe42a3f8766ec707b2ef8b1f9def979edab0` |
| 启用，同一 `LabRunState` 和槽，外长度 107，面板标为容量超限 | `10058/10000` | `4346fa2055f021758c785605503d974540898c4033701c4507083c3dfc3948b1` |

`capacity.evidence` 中的 `kind` 为 `official-panel-observation`。`sourceSha256` 标识归档见证，`profileSha256` 标识匹配的配置字节。`inputPanel: "observed"` 表示输入 GIL 与归档读数的见证逐字节相同。另一份 GIL 匹配同一配置时返回 `inputPanel: "unknown"`，该文件的官方容量仍待实测。`scene_apply_save_config` 回执根据实际写出的 GIL 副本重新匹配 `capacity`。配置组合未命中时，`capacity.status` 为 `unknown`，`observedUsage` 为 `null`。完全没有模板、外长度 3、多槽、其他结构和版本均不属于归档配置。

同一实验槽的外长 `106` 和 `107` 官档仅在 `f31` 的槽长度值和相关保存差异上有变化。长度 `107` 超过数据量上限但仍可由编辑器保存，长度 (107 < 200) 的结构计数可在限额内。声明匹配与容量报告均只覆盖静态证据。超限状态的试玩和发布未在这两份快照中执行。

## 局内存档升级对比

`scene_compare_native_save_upgrade` 只读取上一个版本和候选版本。两份 GIL 必须位于工作区或已配置的存档根中，其内嵌关卡 ID 必须都与 `levelIdentity` 一致。先用 `scene_inspect_save_config` 获取各自的 `mapId` 和 `evidence.fileSha256`。用 MCP 调用，或在仓库中运行 `node scripts/dev/mcp_cli.mjs call scene_compare_native_save_upgrade upgrade-args.json`，传入相同的参数。

```json
{
  "previous": {"mapPath": "previous.gil", "sourceSha256": "<旧版 SHA-256>"},
  "candidate": {"mapPath": "candidate.gil", "sourceSha256": "<候选 SHA-256>"},
  "levelIdentity": "1073742009"
}
```

报告按模板、槽、结构体和成员列出可核对的变化。总状态为 `unchanged`、`documented_additive`、`documented_risk` 或 `unknown`。同一槽外层长度从 2 缩到 1 属于指南明确提示的风险。从 1 增到 2 或切换启用状态时，兼容性仍为 `unknown`。若新增成员符合指南，而升级后的节点定义缺少实证，报告会保留新增成员的发现，整体仍可为 `unknown`。官方导入、容量、运行和跨实例持久化仍需独立实测。[官方综合指南 · 局内存档升级](https://act.mihoyo.com/ys/ugc/tutorial/detail/mhzcw29qjjma)

## 写入隔离副本

`scene_apply_save_config` 可以修改上述国服 7.2 单模板、单槽（固定槽键 `slotKey = '1_chip_1'`）。先通过 `scene_inspect_save_config` 读取原件的 `evidence.fileSha256`、`mapId`、`templates[].templateId`。将这些值填到 `mapping.sourceSha256`、`mapping.levelIdentity`、`template.templateId`，并设置 `testCopyConfirmed: true`。可以提供 `template.enabled`、`template.entry` 或两者。不填 `enabled` 时保留开关。不填 `entry` 时保留原绑定和长度。

`entry` 使用 `{ "structId": 1077936129, "outerLength": 2 }` 形式。`structId` 填当前关卡读回的注册 ID，支持两类可核验服务器节点定义的单成员结构：传统单整数（`typeId = 3`，默认值 `0`，`outerLength ∈ [1, 2]`）以及单整数列表（`typeId = 8`，`1 <= innerLength <= 100`，`1 <= outerLength <= 200`，例如 `RunSave { data: int[100] }`，回执另暴露 `slotKey` 与 `totalIntCapacity`）。已有绑定须保留结构体 ID。省略 `outerLength` 时保持既有长度，首次绑定时默认 `1`。可选 `outputName` 使用 1 到 60 个英文字母、数字、下划线或连字符。

工具验证工作区内的暂存文件，再原子发布到工作区 `scenes/saves`。相同输入和目标复用已验证的副本。已有不同内容时拒绝覆盖。返回的 `mapping` 随副本更新。工具只改变目标模板受支持的字段及相应容器长度，保留源文件和未知根字段 `f46`。写后验证仅覆盖静态字节和读回。从零创建模板或结构体、修改成员、多模板或多槽、多成员复杂结构，以及官方导入、面板数据量实测、运行和跨局持久恢复仍待验证或尚未实现。

## 字节证据

| 来源 | SHA-256 与观察 |
| --- | --- |
| 官方教学 GIL `mhg6ak9g62oy_字典与结构体.gil` | `370f5c3c0d57f363f9172c420981c85976e1ad2b1c7abe596b65a5b0ff3b84e5`。基础结构体 `1077936130` 有 `4100` 类库注册和三种节点定义。无原生存档结构体及模板。 |
| MCP 仓库 48 个教学 `.gil`，16 个测试 `.gil` | 64 个均为 GIL 种类 `2`。其中 43 个有空的 `f31`，21 个没有 `f31`。无填充的模板记录。 |
| Ayaya `ingame_save_structs_bootstrap.gil` | `4c266aee309d6e0b48823e68ca14142fe89ff238bfeed859936764c72fa67289`。`f10` 切片，三个结构体带原生类别 `2`，配置 ID 为 `1077936129`、`1077936130`、`1077936131`，对应的三个角色节点组为 `1610612761–1610612763`、`1610612764–1610612766`、`1610612767–1610612769`。缺完整地图库和模板。固定 Ayaya 源 SHA `189cb6aa6f5a060ce5791bc77412f0073cbcc51f` 的 26 个跟踪 `.gil` 中无填充模板。 |
| Ayaya 兼容性试验副本 | `4bec12b0069fe87ec51eb8ad7bed4d47552f7d105b16de4b0093f72efb3979f1`。见下文。 |
| 7.2 隔离关卡首次官方保存 | `c8617e61acb6b10412e8380c3fa48a5d6a5adc0c36f37bf106f3b5193af53775`。`f31.f1.f1` 为模板 ID `1073741825`，`f31.f1.f2.f501` 为编辑器名称「局内存档」，`f6` 的 `31` 类页签新增同 ID 的 `4400` 注册。面板显示启用、容量 `0/10000` 和未选择结构体的占位行。 |
| 7.2 同关卡只关闭空模板 | `0710fd0eed3f2e330c5093d3185a9192237be91e460f0056d940877515e64c2a`。同模板删除 `f31.f1.f2.f1` 的 varint `1`，模板区其余字节相同。根 `f46` 也更新，工具保留源 `f46` 字节。除此之外各根字段原样保留，含模板注册和其它资源。 |
| 7.2 同关卡新增局内存档结构体 | `52670e81ea70ee62bf2e13d9d4b5639f38a793c2e522ec8674f0ae441998a5a6`。`f10.f6` 新增两份 kind `2` 镜像，结构体 ID `1077936129`、内部索引 `2`，成员 `token` 的 ID 为 `1`，整数默认 `0`。`f6` 新增 `33/4600` 注册。`f10.f2` 在服务器图类型 `20000` 下新增三种角色，在 `20001`、`20002`、`20007` 下分别新增拼装及拆分。`f21` 和 `f46` 同次更新，尚待证实结构体和引脚 ID 分配规则。 |
| 7.2 同一槽绑定既有结构体，保持关闭 | `ba68cedca8594d7cf82c79a6464d043ab457d1e2f4479d5af603fbd65decb042`。槽 `f31.f1.f2.f2` 下 `f2` 由空变为 `{f1=1,f2=1077936129}`，长度为 `1`。 |
| 7.2 启用同一已绑定槽 | `79bcaed3d5f122d39d85affe63fe970424b1a8361716d6df9adc64cc006d479e`。模板 `f31.f1.f2.f1` 新增 varint `1`，槽和注册原样。编辑器容量显示 `42/10000`。 |
| 7.2 同一已绑定槽长度从一改二 | `f22380868803fd4b0fa1bea54ec73f0956dff8210aba9adf01dfc301ebefb6fa`。槽 `f31.f1.f2.f2.f3` 从 `1` 改为 `2`，绑定 ID 和开关原样。编辑器容量显示 `84/10000`。 |

社区字节调查将 `f31.f1` 指向模板、`f31.f3` 指向试玩数据。单槽首次绑定、启用和改长度的三个官方相邻对照中，根字段均只有 `f31` 和 `f46` 改变。`f4`、`f5`、`f35` 等域保持原样。玩家变量的运行时生成、跨实例恢复和容量通式仍待实测。参考 [固定社区调查](https://github.com/hang-ZYM/qianxing-format-docs/blob/da39a25cd33c6e5a612e61e1287b3e30d0d9ac09/手册/10_其他内容域.md)。

国服 7.2 的 MODE 整图导入并首次保存后，原有模板 `1073741825` 保持启用，唯一槽仍绑定整数结构体 `1077936129`，外层长度为 `2`。`f31.f1`、`f10.f6`、相关 `f10.f2` 定义和 `f6` 的 `31/4400`、`33/4600` 注册均与候选逐字节一致。单独移植模板或结构体和工具写入副本的官方导入仍待验证。[三份快照与导入范围](notes/native-persistence-integration.zh-CN.md#mode-整图的官方导入与首次保存)

## 复跑 Ayaya 兼容性试验

在独立临时目录检出 Ayaya `189cb6aa6f5a060ce5791bc77412f0073cbcc51f`。Ayaya 代码和样本遵循 GPL 项目许可，本仓库实现复用 MIT `wire.mjs` 和独立测试夹具。Ayaya 仅用于单独的兼容性试验。以下 `MCP_REPO`、`AYAYA_REPO`、`PROBE_JSON` 分别为 MCP 检出绝对路径、Ayaya 检出绝对路径，以及 STH 实验 `save-probe.json` 的绝对路径。实验来源为 `FurinyaDev/Slay-the-Heavens-Fork-A@985346b545beba4a65e50c8b36aa6f858bc8b2eb` 的 `experiments/native-persistence-probe/save/`。

```sh
case_dir=$(mktemp -d)
python - "$case_dir" "$PROBE_JSON" <<'PY'
import json
import sys
from pathlib import Path

root, spec = map(Path, sys.argv[1:])
fields = json.loads(spec.read_text(encoding="utf-8"))["v1Fields"]
destination = root / "管理配置" / "结构体定义" / "局内存档结构体" / "NativeSaveProbe.py"
destination.parent.mkdir(parents=True)
payload = {"type": "Struct", "struct_type": "ingame_save", "struct_name": "STH_EXP_SAVE_ROW", "fields": [
    {"field_name": f["name"], "param_type": f["type"], "default_value": {"value": f["default"]}} for f in fields
]}
destination.write_text('STRUCT_ID = "probe-row"\nSTRUCT_TYPE = "ingame_save"\nSTRUCT_PAYLOAD = ' + repr(payload) + '\n', encoding="utf-8")
PY
cd "$AYAYA_REPO"
source_gil="$MCP_REPO/knowledge/samples/gil/mhg6ak9g62oy_字典与结构体.gil"
python -X utf8 private_extensions/run_ugc_file_tools.py project import-ingame-save-structs \
  --dangerous --project-archive "$case_dir" "$source_gil" "$case_dir/first.gil"
```

原 CLI 在产出文件前报 `AttributeError`，因为当前包未导出 `_decoded_field_map_to_dump_json_message`。以下诊断只给独立 Python 进程临时补绑定，继续观察这一版本的归档产物。`first.gil` 是临时诊断文件。

```sh
python -X utf8 - "$case_dir" "$source_gil" <<'PY'
import sys
from pathlib import Path

sys.path[:0] = [str(Path.cwd() / 'private_extensions'), str(Path.cwd())]
from ugc_file_tools import struct_def_writeback
from ugc_file_tools.node_graph_writeback.record_codec import decoded_field_map_to_dump_json_message
from ugc_file_tools.unified_cli.main import main

struct_def_writeback._decoded_field_map_to_dump_json_message = decoded_field_map_to_dump_json_message
case_dir, source_gil = sys.argv[1:]
main(['project', 'import-ingame-save-structs', '--dangerous', '--project-archive', case_dir,
      source_gil, str(Path(case_dir) / 'first.gil')])
PY
sha256sum "$source_gil" "$case_dir/first.gil"
cd "$MCP_REPO"
node --input-type=module - "$case_dir/first.gil" <<'JS'
import {inspectSaveConfig} from './src/scene/save-config.mjs';
const result=inspectSaveConfig({mapPath:process.argv[2]});
console.log(result.structureStatus,result.templateStatus,result.issues,result.evidence);
JS
```

工具报告配置 ID `1077936131` 和镜像内部索引 `13`。通过 `wire.mjs` 单独读取产物，两个结构体镜像各有五个成员，默认值依序为 `0`、`0`、`false`、`""`、`[0,0]`。结构体外层仍写着源基础结构体的索引 `11` 和成员数 `3`，由此触发 `UNSUPPORTED_STRUCTURE_RECORD`。三条新定义 `1610612743`、`1610612744`、`1610612745` 的角色链接及引脚正确指向新 ID。新 ID 没有 `4100` 库条目。根字段 `f21` 也发生了字节级变化，源文件哈希保持不变。`f31` 为空。当前证据不支持通过该链路发布结构体或模板写入工具。

## 容量与升级门禁

`10000` 是官方面板的「数据量」上限。标量、列表、字符串及长度的权重仍待实测，归档读数仅供匹配已观察配置。离线写入继续依据模板、注册和静态读回校验。编辑器导入、校验、运行和跨实例恢复仍需独立取证。官方文档说明配置总量超过上限会阻止试玩或发布，运行中的超长列表在存档时只保留前缀。参考 [局内存档](https://act.mihoyo.com/ys/ugc/tutorial/detail/mhzcw29qjjma)。

升级优先保留已发布模板、结构和成员身份，按官方允许的方式追加条目或成员。配置验证顶多证明当前文件，既有玩家运行数据的恢复需要独立实测。TASK-53 的正式 Schema 等待同一实验关卡身份的官方导入、容量测量、新玩家首次进场、正常退出后新实例、内外层截断、旧档增量加载、断网与强杀收据。实验代码和异常用例复用上面固定的 STH 探针。

## 从官方见证存档复制玩家图

`scene_copy_native_save_graph`（`src/scene/native-save-graph.mjs`）在工作区创建一份 GIL 副本，将同一关卡的官方保存见证中完整的玩家服务器图写入既有图槽。适用于 CNRELWin7.2.0、已启用的已注册单槽模板（单整数或单整数列表），以及带 Type 26 针脚和相应 affiliation 的原生结构体图。整图复制时严格核验真正原生存档 `Get(50)`/`Set(22)` 节点的引脚 `3:1 === '1_chip_1'`（`nativeSaveSlotKey`）：若见证错误绑定为 `structure.name` 则直接拒绝，不做隐式改绑；普通自定义变量节点不受影响（零误报）。输出按原字节保留图节点、针脚和 affiliation 的未知字段。

传入 `mapPath`、`witnessMapPath`、两份文件的 `sourceSha256` 和 `witnessSha256`、内嵌 `levelIdentity`、`graphId` 以及 `testCopyConfirmed: true`。目标与见证的图 ID、图名和图类型须一致，且均有同一唯一且启用的玩家模板挂载。图外上下文须逐字节一致，包括模板、结构定义、节点定义和注册。允许官方保存样本中已观察到的 `f46` 第一记录的两个整数变化，副本保留目标的全部 `f46`。

```sh
MILIASTRA_ALLOW_LIVE_WRITE=0 node scripts/dev/mcp_cli.mjs call scene_copy_native_save_graph args.json
```

返回 `graphSha256`、`outputSha256`、实际模板与结构 ID、玩家模板 ID及工作区副本路径。重复传入同一参数可复用同字节副本。结果为离线读回，官方导入、运行及持久性均为 `unknown`。TypeScript 编译仍使用 `write_graphs`。

## 从 TypeScript 构建原生玩家存档图

`scene_build_native_save_graph`（`src/scene/native-save-build.mjs`，经 `src/core.mjs` 与 `src/adapter.mjs` 驱动）将受限的存档读写协议接入普通 Genshin-TS 类型检查和编译。目标是 CNRELWin7.2.0 关卡中已挂到玩家模板的空服务器图。该关卡应已有启用并注册的单槽模板（`slotKey = '1_chip_1'`），绑定既有单整数结构（`typeId = 3`，`outerLength ∈ [1, 2]`）或既有单整数列表结构（`typeId = 8`，例如 `RunSave { data: int[100] }`，`1 <= innerLength <= 100`，`1 <= outerLength <= 200`）。官方见证提供已保存的 Get、Set、列表和结构体节点及其注册，见证图 ID 可与目标图 ID 不同。构建器会将产出的原生存档 `Get(50)`/`Set(22)` 节点的引脚 `3:1` 统一重绑为 `'1_chip_1'`（即使原始见证来自旧的 `structure.name` 样本）。

以下为同关卡见证的 MCP 参数。

```json
{
  "mapPath": "<目标副本.gil>",
  "witnessMapPath": "<同关卡官方见证.gil>",
  "sourceSha256": "<目标 GIL SHA-256>",
  "witnessSha256": "<见证 GIL SHA-256>",
  "levelIdentity": "1073742010",
  "graphId": 1073741826,
  "witnessGraphId": 1073741825,
  "binding": {"templateId": 1073741825, "structId": 1077936129, "member": "token"},
  "protocol": "native-save-v1",
  "testCopyConfirmed": true,
  "code": "<完整 Genshin-TS 源码>"
}
```

下例为传统单整数结构对应的目标空槽源码：写入表达式生成单行整数值，写入时替换整个持久化列表；读取先检查列表长度，并在正数分支中读取索引 `0` 的成员。针对单整数列表结构（`RunSave { data: int[100] }`），构建器额外支持多行 `int_list` 占位（以 `dict<'int', 'int_list'>` 承载多行索引读写）与空列表写入以实现 `clear()`；同时仅允许目标已注册的 `monitor_signal` / `send_signal` / `clientScript` 节点（`kind = 22001`）进入白名单，在编译前执行 `signalDeclarationFaults` 校验，并将 `monitor_signal` 纳入受保护读取 BFS 起点以强制 `NATIVE_SAVE_BUILD_UNGUARDED_READ` 守卫检查。

```ts
import { g } from 'genshin-ts/runtime/core';

g.server({ id: 1073741826, name: '_GSTS_ExampleSaveGraph' })
  .on('whenUiControlGroupIsTriggered', (event, f) => {
    const player = event.eventSourceEntity;
    const token = 97n - event.uiControlGroupIndex;
    f.setCustomVariable(player, '__MCP_NATIVE_SAVE_WRITE__', [token], false);
    const rows = f.getCustomVariable(player, '__MCP_NATIVE_SAVE_READ__').asType('int_list');
    const rowCount = f.getListLength(rows);
    if (rowCount > 0n) {
      const row = f.getCorrespondingValueFromList(rows, 0n);
      f.printString(f.dataTypeConversion(row + 11n, 'str'));
    }
  });
```

跨关卡使用官方见证时，加上 `witnessLevelIdentity`，填见证 GIL 的内嵌关卡 ID。`levelIdentity` 始终填目标 ID。两个 ID 都须与各自输入一致并互不相同。目标还没有注册时，可先用 `scene_copy_native_save_registration`（`src/scene/native-save-registration.mjs`）将真实见证中的匹配注册复制到兼容的目标副本（支持单整数与 `RunSave { data: int[100] }` 且 `outerLength = 1..200`，复制期间保留目标既有 `f10.f5`/`f10.f2` 信号定义并避免 ID 冲突），再用 `scene_add_graph` 以 `attachToPrefab: "player"` 准备空图。读取最后一个副本的 SHA-256 用作 `sourceSha256`，图 ID 和名称用该步骤的回执。

跨关卡构建（`src/scene/native-save-cross-level.mjs`）核对玩家模板身份、原生定义、注册和模板绑定。单整数既有外层长度 `1`、`2` 来自真实对照，单整数列表 `outerLength = 1..200` 已完成离线单测覆盖，构建保留目标配置和图挂载。工具核对见证原生节点的局部接线，再用本轮编译的 GIA 和 IR 构建目标图并读回 GIL。图中若残留可识别的见证专属引用，构建失败。参数可选 `outputName` 固定副本文件名。回执包含两个输入哈希、`codeSha256`、图哈希和输出哈希，跨关卡时还会返回 `witnessLevelIdentity`。失败时没有发布的候选，官方导入、运行与跨局持久性均待实测。

在本地可信工作区用普通 CLI 调用。

```sh
MILIASTRA_ALLOW_LIVE_WRITE=0 node scripts/dev/mcp_cli.mjs call scene_build_native_save_graph args.json
```

## 从未注册副本构建原生存档

`scene_create_native_save`（`src/scene/native-save-create.mjs`）面向兼容的 CNRELWin7.2.0 未注册副本。工具使用固定版本的注册见证和玩家图见证，在内部依次复制启用的单槽注册（支持传统单整数及 `RunSave { data: int[100] }`、`outerLength = 1..200`，同时保留目标既有信号定义与普通成就绑定）、按需添加界面按钮、分配并挂载玩家图、编译调用者源码。目标无需预先创建空玩家图。已占用的存档配置由工具拒绝，可在已有注册及空图槽上用 `scene_build_native_save_graph` 构建。

为三个 GIL 分别提供 `mapPath`、文件的 `sourceSha256` 和内嵌 `levelIdentity`。`donor` 另附该 GIL 中已启用的 `templateId` 与其 `structId`。`witness` 另附含原生读写节点的 `graphId`。`member` 须与注册中的成员名一致。下面的 ID 对应单整数离线验证所用的三个角色。

```json
{
  "target": {"mapPath": "<未注册目标.gil>", "sourceSha256": "<目标 SHA-256>", "levelIdentity": "1073742706"},
  "donor": {"mapPath": "<注册见证.gil>", "sourceSha256": "<注册见证 SHA-256>", "levelIdentity": "1073742009", "templateId": 1073741825, "structId": 1077936129},
  "witness": {"mapPath": "<玩家图见证.gil>", "sourceSha256": "<图见证 SHA-256>", "levelIdentity": "1073742010", "graphId": 1073741825},
  "member": "token",
  "playerGraph": {"name": "_GSTS_ExampleSaveGraph", "code": "<完整 Genshin-TS 源码>"},
  "button": {"name": "WriteNative101", "key": 7, "position": [0, -180]},
  "outputName": "native-save-test",
  "testCopyConfirmed": true
}
```

源码在 `g.server({ id: __MCP_GRAPH_ID__, name: __MCP_GRAPH_NAME__ })` 中使用两个保留标识符。工具将这两处替换成实际分配的图 ID 和 `playerGraph.name` 后执行普通 Genshin-TS 类型检查与编译。读写用前一节的 `__MCP_NATIVE_SAVE_READ__` 和 `__MCP_NATIVE_SAVE_WRITE__` 协议。`button` 可省略。需要界面触发时，调用者代码负责处理 `whenUiControlGroupIsTriggered`。`outputName` 可省略。

```sh
MILIASTRA_ALLOW_LIVE_WRITE=0 node scripts/dev/mcp_cli.mjs call scene_create_native_save args.json
```

成功时 `mapPath` 指向本次在工作区发布的唯一候选副本。回执含三个输入和输出的 SHA-256、模板和结构身份、已挂载的玩家图 ID 及图哈希。读取见证、组装、类型检查、编译或读回失败时均不发布候选。三个输入文件保留原字节。`verification` 记录静态读回，官方导入、运行及跨局持久性均为 `unknown`。若 `capacity` 匹配已有观测配置，可通过其 `evidence.sourceSha256` 追溯原观测 GIL。候选本身的官方占用需另行实测。

## 在原生存档图中绑定普通成就

`scene_build_native_save_graph` 和 `scene_create_native_save` 都可接收顶层 `achievementBindings`，在同一玩家图中编译原生读写节点和已有普通成就的查询、设置或增量计数节点。先用 `scene_inspect_achievements` 读取目标的普通成就序号、`sourceSha256` 和关卡 ID。也可从该目标的 `scene_apply_achievements` 后继映射取值。应用成就配置后，使用相应的副本路径。

```json
{
  "achievementBindings": {
    "sourceSha256": "<原始目标 GIL 的 SHA-256>",
    "levelIdentity": "1073742706",
    "configVersion": "native-probe-v1",
    "serials": [{"key": "native.probe.achievement", "serial": 2}]
  }
}
```

分步构建时，映射的 SHA-256 对应 `mapPath` 的当前空图槽副本。一键创建时，它对应请求的 `target`。一键创建在内部核对原始目标和编译阶段的关卡 ID 与完整成就根字段字节，再将通过核对的映射用到新挂载的图。不同关卡的存档见证只提供原生存档节点与注册证据，已有普通序号取自目标。

源码在实际服务器事件回调内直接传入 `achievementSerial('native.probe.achievement')` 作为 `queryIfAchievementIsCompleted`、`setAchievementProgressTally` 或 `changeAchievementProgressTally` 的第二个参数。声明实际使用的键。一键创建仍使用前一节的图 ID 和名称保留标识符。完整成就配置保留原字节。映射过期、关卡身份不符、业务键未知、序号缺失或成就引脚读回不符时，工具拒绝发布候选。

成功回执中的 `achievementBindings.sourceSha256` 对应产物。`achievementBindingVerification` 含输入和输出哈希、实际节点及其序号，一键创建另报告内部图槽输入的 `stagedSourceSha256`。官方导入、运行、成就状态和跨局持久性仍需实测。省略 `achievementBindings` 时沿用原生构建的既有请求和回执。

## 多行整数列表扩容、信号桥接合同与三态台账

### Step 1 只读容量估算与锁定布局

基于两份业务仓库的只读代码基线估算单玩家整局紧凑态整数需求：

| 只读基线 | 未压缩规模（int 估算） | `int32` 紧凑打包规模 |
| --- | --- | --- |
| `FurinyaWorks/Slay-the-Heavens@develop`（`ae39d4f`，只读） | 房间边界 `1,064`（典型）/ `1,645`（严格） | `135–220`（固定 2-int/卡方案为 `165–300`） |
| `Primostone-Battlegrounds/Super-Auto-Pets@develop`（`4286d9d`，只读） | Arena `488–628` / 8 席 `solo_room` `2,004–2,564` | Arena `36–56` / 8 席 `solo_room` `135–216` |

两项目合集紧凑目标为 `N_max = 220–300` ints。据此锁定存储布局：单槽 `slotKey = '1_chip_1'` + 单成员结构体 `RunSave { data: int[100] }` + `outerLength = 5`，总逻辑容量 `L = 500` ints，严格处于编辑器单列表上限 `<= 100`、运行期列表上限 `<= 1000` 及外层长度上限 `<= 200` 之内。

### 信号桥接合同（`src/scene/native-save-bridge.mjs`）

- 规范 `SaveBridgeContract` 定义 5 条信号：`NS_SAVE_REQ`、`NS_LOAD_REQ`、`NS_CLEAR_REQ`（客户端→服务端）及 `NS_SAVE_ACK`、`NS_LOAD_ACK`（服务端→客户端）。
- 状态码常量 `SAVE_BRIDGE_STATUS`：`OK_DATA = 1`、`OK_EMPTY = 2`、`ERR_REJECTED = 3`、`ERR_READ_FAILED = 4`。显式区分正常空档（`OK_EMPTY`）与读回失败/校验异常（`ERR_READ_FAILED`）。
- 跨端防溢出有符号 32 位整数校验和 `computeSaveChecksum`：`MOD = 1000003`、`BASE = 131`，在 JS、Lua 5.3+ 与 Genshin-TS 服务端节点图之间完全同算。
- 提供 `generateSaveBridgeServerTs`（服务端 TS 节点图源码生成）、`generateSaveBridgeLua`（经 `luaparse` 语法校验的 Lua 客户端桥）与 `createSaveBridgeVerifier`（离线 DoD-4 合同验证器，显式返回 `runtimeVerified: false`，不替代国服 7.2 实机运行）。

### 三态台账

- **已打通（仅限离线配置读写、编译、静态读回与单元测试验证）**
  - `src/scene/save-config.mjs`：导出 `nativeSaveSlotKey = '1_chip_1'` 作为唯一槽键 SSOT；暴露 `slotKey` 与 `totalIntCapacity`；同时支持传统单整数（`typeId = 3`，`outerLength ∈ [1, 2]`）与单整数列表（`typeId = 8`，`1 <= innerLength <= 100`，`1 <= outerLength <= 200`）。
  - `src/scene/native-save-registration.mjs`、`src/scene/native-save-create.mjs`、`src/scene/native-save-cross-level.mjs`：扩展至 `RunSave { data: int[100] }`（`outerLength = 1..200`）；注册复制时保留目标既有信号定义（`f10.f5`/`f10.f2`）并避免 ID 冲突；传统单整数与普通成就绑定保持原行为。
  - `src/scene/native-save-graph.mjs`：整图复制对原生存档 `Get(50)`/`Set(22)` 节点严格校验引脚 `3:1 === '1_chip_1'`（拒绝错绑为 `structure.name` 的见证且不做隐式改绑；普通自定义变量零误报）。
  - `src/scene/native-save-build.mjs`、`src/core.mjs`、`src/adapter.mjs`：将产出原生存档 `Get(50)`/`Set(22)` 引脚 `3:1` 统一重绑至 `'1_chip_1'`（兼容旧 `structure.name` 见证）；支持多行 `int_list`（`dict<'int', 'int_list'>` 占位）与空列表 `clear()`；仅白名单放行目标已注册的 `monitor_signal` / `send_signal` / `clientScript`（`kind = 22001`）；执行 `signalDeclarationFaults` 校验并将 `monitor_signal` 纳入 `NATIVE_SAVE_BUILD_UNGUARDED_READ` 受保护读取 BFS。
  - `src/scene/native-save-bridge.mjs`：规范 `SaveBridgeContract`、`SAVE_BRIDGE_STATUS`、防溢出校验和、服务端 TS 生成器、`luaparse` 校验 Lua 客户端桥与离线 DoD-4 合同验证器（`runtimeVerified: false`）。
- **待验证（必须经国服 7.2 官方编辑器 / 实机试玩取证，禁止以离线单测推断成功）**
  - 国服 7.2 官方编辑器面板对 `RunSave { data: int[100] } × outerLength = 5` 的真实数据量读数（需确认 `<= 10000`，依赖官方 CN 7.2 donor + witness `.gil`）。
  - 基于官方 CN 7.2 `RunSave { data: int[100] }` donor + witness `.gil` 生成正式可下载实验 `.gil`。
  - 国服 7.2 编辑器三会话无结算实机运行闭环（开启「下次试玩自动填充保存数据」：会话 1 满载 500 int 写入 + ACK + 中途退出 → 会话 2 逐元素比对一致 + `clear()` + ACK + 中途退出 → 会话 3 显式返回 `OK_EMPTY` 且与 `ERR_READ_FAILED` / 继承失败明确区分，外加实机 DoD-4 错误请求不覆盖旧档测试）。
  - 单信号 `AddIntList` 传输 500 int 的实机运行期上限（确认单包可行或需最小分片传输）。
  - 异常断线 / 强杀持久性及正式发布后的线上持久性（明确不在本里程碑范围内，保持 `待验证`）。
- **尚未实现**
  - 脱离官方 donor/witness 从零生成 `f10.f2` 节点定义与 `f7` 相关表项。
  - 多槽模板与多成员复杂结构体的写入及编译。
  - 面板「数据量」的通用计量公式。

## 回归

```sh
MILIASTRA_ALLOW_LIVE_WRITE=0 node --test tests/native-save-config.test.mjs
MILIASTRA_ALLOW_LIVE_WRITE=0 node --test tests/native-save-graph.test.mjs
MILIASTRA_ALLOW_LIVE_WRITE=0 node --test tests/native-save-build.test.mjs
MILIASTRA_ALLOW_LIVE_WRITE=0 node --test tests/native-save-int-list.test.mjs
MILIASTRA_ALLOW_LIVE_WRITE=0 node --test tests/native-save-signal-bridge.test.mjs
MILIASTRA_ALLOW_LIVE_WRITE=0 node --test tests/host/native-save-create.test.mjs
```

覆盖官方负对照、独立合成正例、错误 GIL 种类、镜像/计数冲突、重复 ID、缺失注册与节点定义、错误节点引脚（含 `3:1 === '1_chip_1'` 严格核验）、不可解码节点、模板区指纹、未知模板布局、结构体与成员身份冲突、声明违规、单槽 `int[]`（`RunSave { data: int[100] }`）多行读写与 `clear()`、信号白名单与 `monitor_signal` 守卫读取、防溢出校验和、`luaparse` Lua 客户端校验、离线 DoD-4 合同及源文件字节保全。合成夹具与离线验证器（`runtimeVerified: false`）只提供离线格式与合同覆盖，不证明国服 7.2 实机导入或运行结果。`npm run test:host` 包含同一声明在 MCP 和薄 CLI 上的读回比对。
