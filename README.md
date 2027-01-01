# @yungui/omni-score

中性乐谱工程文档与 Web 钢琴窗编辑器。纯文档内核与 React 编辑器分层导出，不绑定认证、网络、词典或合成协议——宿主通过 `EditorBackend` 注入这些能力。

## 包入口

| 入口 | 内容 | 运行环境 |
|---|---|---|
| `@yungui/omni-score` | 文档模型、编辑原语、时间轴解析/切段、音素时长计划、MIDI 导入导出、段载荷构建、规范指纹、工程文件 `.osr` 序列化 | 纯 JS，零 React / DOM / 网络依赖 |
| `@yungui/omni-score/react` | `ScoreEditor`、`useScoreEditor`、`PianoRoll`、`PianoOverview`、渲染队列、WebAudio 播放层 | React + Konva + WebAudio（宿主提供 peer） |
| `@yungui/omni-score/style.css` | 编辑器样式（`.os-*` 类 + `--os-*` 主题变量默认值） | 浏览器 |

## 文档模型（`ScoreDoc` / `StudioDoc` v2）

```ts
interface StudioDoc {
  version: 2;           // 持久化格式版本标识
  name: string;
  tempo: number;        // BPM
  ticksPerBeat: number; // PPQ（缺省 480）
  tracks: StudioTrack[];
}

type StudioTrack = VocalTrack | AudioTrack;

interface VocalTrack {
  id: string;
  kind: 'vocal';
  name: string;
  /** 轨道缺省语言（低于 syllable.language，高于编辑器/选项缺省） */
  language?: string;
  notes: StudioNote[];
  /** 参数曲线：所有曲线共享 tick 网格 { stepTick, curves: { id, values }[] } */
  curves: VocalCurves;
}

interface AudioTrack {
  id: string;
  kind: 'audio';
  name: string;
  /** 音频片段：只引用宿主资产 assetId，不内嵌 PCM */
  clips: AudioClip[];
}

interface StudioNote {
  id: string;
  start: number;        // 起始 tick
  length: number;       // 长度 tick
  midi: number;
  lyric: string;        // 显示标签 / G2P 输入；空字符串且无 syllable 音素 = 休止（不再截成单字）
  pinyin: string;       // 发音覆写；空 = 由宿主 G2P 解析
  groupId: string;      // 拖音合并：同组相邻音符共用一个音节
  /** 结构化音节（只挂在组首载体）；phonemes 非空即视为有发音 */
  syllable?: SyllableSpec;
}

interface SyllableSpec {
  phonemes: string[];           // 有序音素 token；有效发音单元要求非空
  language?: string;            // 单元默示语言（带 lang/ 前缀的 token 由宿主按前缀解析）
  automation?: PhonemeAutomationLayer; // 编辑层：绝对秒 + token/显式语言签名
  user?: PhonemeUserLayer;             // 用户层：稀疏边界位移比例 + 签名
}

interface PhonemeAutomationLayer {
  durations: number[];
  signature: string;            // phonemeUnitSignature(phonemes, language)
}

interface PhonemeUserLayer {
  /** 边界键（内部音素下标字符串 / 跨音节共享键 'next'）→ 偏移秒 / 左侧单元当前 unitSeconds */
  offsets: Record<string, number>;
  signature: string;
}
```

- 位置用 tick 表达，绝对秒由 `tempo` / `ticksPerBeat` 折算。
- 参数曲线 `VocalCurves` 的网格点数由各曲线 `values.length` 推导（`curveGridLength`），持久化结构中不再单独存 `length`。
- `resolveTimeline` 会剔除重叠音符、补空隙休止，再经 `splitSegments` 切成无绝对位置的渲染段。
- `buildSegmentPayload` 产出纯契约载荷（`syllables` / `members` / `unknown` / `effective` / `headPadSeconds` / `tailPadSeconds` / `curves`），不含任何合成协议字段；UI 派生视图 `groups` / `blocks` 由 `groupViews` / `phonemeBlocks` 单独计算（React 层挂在 `SegmentView` 上），不参与默认指纹。
- 乐句首尾默认补 100ms SP 边距（首尾本身已是休止则不补）：宿主组装逐音素 state 时调用 `buildPhrasePhonemeLayout(segment.notes, payload)`，内部按 DS 词（韵母开词、声母随前词）分组，使头 SP 词收首声母、韵母精确落在主音符拍点，且逐词音素时长之和等于该词音符预算。钢琴窗默认音素条 `phrasePhonemeBlocks`（及编辑器 `views[].blocks`/`boundaries` 同源函数 `phrasePhonemeLane`）与渲染端 `layout.phonemeDurations` 严格同源（未垫音素块 1:1 对应 `payload.syllables`）：无用户偏移时走 DS 词基线（首声母 `startSec < 0` 在音符起点前、韵母起点对齐音符拍点）；有用户偏移时直接在扁平时间线上叠加，非休止相邻边界（含声母｜韵母、跨音节与休止两侧边界）全部可自由拖动。边界拖拽由 `planPhraseBoundaryOffset` 换算为用户层偏移（`'0'..` / `'next'` / `'head'`），松手落点与预览一致且只转移相邻两音素时长、不动其余块，总时长严格守恒。要让拍点前声母真正被播出来，宿主渲染返回波形应保留头边距（裁尾边距即可），并在 `SegmentRenderResult` 返回 `offsetSec: -headPadSeconds`（缺省 `0` 向后兼容已裁好段体的宿主），编辑器排程与导出会按 `startSec + offsetSec` 落位；时长预测结果用 `trimEdgePhonemes` 去掉每侧一个边距 SP。
- 钢琴窗交互默认值：空白处非追加点击清空选区并关闭歌词编辑（`studio.resetFocus()`）；任何工具下只要按下会进入右缘改时值（与 `canStartNoteResize` 同一判定），悬停即显示 `ew-resize`。
- 音符吸附：不再提供固定档位下拉，只保留自动吸附开关（工具栏“吸附”按钮或快捷键 `Q`）。开启时（`view.snapEnabled = true`）吸附分母 `view.snap` 由 `autoSnapDivision(pxPerTick, ticksPerBeat)` 随缩放自动维护：取屏幕上间距不小于 `AUTO_SNAP_MIN_PX`（12px）的最细时值网格，网格细分线阈值同步为 12px，所见网格即吸附步长；关闭时 `view.snap = 0`（自由移动）。`cycleSnap()` 保留原名但语义改为开关切换。

### 结构化音节与三层音素时长

`omni-score` 不做 G2P，也不绑定具体语言：宿主可直接写 `note.syllable.phonemes`，也可把 `EditorBackend.resolveSyllable` 作为可选发音生产者（显式音素优先，命中时不调用 resolver）。语言优先级为 `syllable.language ?? note.language ?? track.language ?? options.language ?? 'zh'`，并进入默认指纹。

三层模型把“自动先验 / 宿主编辑 / 用户微调”分开存储：

| 层 | 存储 | 说明 |
|---|---|---|
| 原始层 | 不落盘，纯派生 | `defaultUnitDurations(unitSeconds, count)` 20% 保底规则；`unitSeconds` 为音节成员音符秒和 |
| 编辑层 | `syllable.automation = { durations, signature }` | 绝对秒数组 + token/显式语言签名；签名失配失效回原始层；宿主重写不自动清用户层 |
| 用户层 | `syllable.user = { offsets, signature }` | 稀疏边界位移比例（偏移秒 / 左侧单元当前 `unitSeconds`）；音节内部边界只转移相邻音素，跨音节键 `'next'` 只改相邻两音素 |

段级规划器 `planPhonemeDurations(units)` 先按当前单元时值归一化各单元下层基准，再把用户边界位移叠加到绝对位置，左到右单调投影到最小音素时长走廊 `m = min(0.01, T / N)`，保证段内总时长严格守恒、所有时长有限非负，并返回计划时间线上的边界元数据与下层基准 `baseEffective`；编辑器音素行与渲染逐音素时长的展示、拖拽统一由扁平时间线的 `buildPhrasePhonemeLayout` / `phrasePhonemeLane` / `planPhraseBoundaryOffset` 承接（仅相邻两休止块之间的边界锁定）。

短内部休止合并（纯函数，用于渲染 `state` 契约）：`isShortInteriorRest(durationSec, hasLeftNote, hasRightNote)` 与 `SHORT_REST_MERGE_SECONDS`（`0.2`）定义「左右紧邻非休止音符、自身 `< 0.2s`」口径；`mergeShortRestUnits(notes, payload)` 把满足条件的纯 `SP` 休止并入前一音符（`durSec` 与 `endTick` 同步顺延），从 `members` / `syllables` 剔除对应单元，其 `effective` / `baseEffective` 预算并入前一保留单元末音素，并同步过滤等长的 `userOffsets`（首尾休止、`AP`、相邻其他休止不动）。`buildPhrasePhonemeLayout(notes, payload, { mergeShortRests: true })` 在布局前自动执行该合并，默认 `false`。**渲染与预测必须区分**：`predictDurations` 链路不要合并（保持 `mergeShortRests: false`），否则返回的逐音素时长不再与未合并的 `payload.syllables` 扁平音素 1:1；编辑器 UI 音素条 `phrasePhonemeLane` / `phrasePhonemeBlocks` 始终按未合并视图构建。

宿主/工具写接口（均为纯函数）：

- `applySyllableUnits(doc, inputs, trackId?)`：批量写入 `{ noteIds, phonemes, language?, label? }`，写入组首载体；校验非空 token、同组、完整覆盖连续拖音组；签名不变保留有效编辑/用户层，首音素或显式语言变化时清理前一相邻单元的 `'next'` 偏移。
- `applyAutomationDurations(doc, slices, trackId?)`：写 `{ carrierId, durations, signature? }` 到编辑层；整批原子校验（长度、有限非负、总和 > 0、签名匹配），保留用户层。
- `setUserBoundaryOffsets(doc, edits, trackId?)`：稀疏写 `{ carrierId, key, offsetRatio }`；`null` 或绝对值 `< 1e-12` 删除键；拒绝越界键和非有限值。
- `clearUserPhonemeOffsets(doc, carrierIds?, trackId?)`：显式重置用户层，不影响编辑层。
- `phonemeUnitSignature(phonemes, language?)`：确定性 token/显式语言签名。

直接传音素示例：

```ts
import { applySyllableUnits, applyAutomationDurations, phonemeUnitSignature } from '@yungui/omni-score';

const phonemes = ['en/h', 'en/e', 'en/l', 'en/oʊ'];
let next = applySyllableUnits(doc, [{ noteIds: [note.id], phonemes, language: 'en', label: 'hello' }]);
// 可选：宿主自动化写入编辑层（绝对秒；签名随 token/显式语言变化自动失效）
next = applyAutomationDurations(next, [{
  carrierId: note.id,
  durations: [0.08, 0.12, 0.1, 0.2],
  signature: phonemeUnitSignature(phonemes, 'en'),
}]);
```

旧版 JSON 的 `note.phonemes: { auto?, edited? }` 仅做运行时兼容读取（按 `legacyPlan` 迁移为下层比例/用户边界比例后走同一投影），新数据只写 `note.syllable`；`setLyric` / `setPinyin` 会清空整组旧 `syllable`，且歌词保留完整 `trim()` 文本不再截成单码点。`mergeSelection` / `splitSelection` 把保留的 `syllable` 归并到组首载体，并按组预算变化等比重建编辑层、保留用户层比例。

## 第三方格式导入导出适配接口

omni-score 核心不内置第三方格式实现，也不维护全局格式注册表；宿主（如 DClilt）用纯函数实现自己的适配器，只要产出 `StudioDoc` 即可进入编辑器与 `.osr` 存储：

- `defineScoreAdapter(adapter)`：轻量同步校验并原样返回适配器（不注册到任何全局表）。契约字段：`id` / `label` / `extensions`（小写带点），导入需成对提供 `parse(bytes)` 与 `toDoc(parsed, { candidateIds })`，导出提供 `fromDoc(doc, { trackId, ... })`。`parse` 返回的对象至少包含 `{ name, candidates: FormatCandidate[], warnings: string[] }`，供宿主做候选挑选与告警展示。
- `studio.replaceDoc(next, { warnings?, message?, emptyError? })`：`useScoreEditor` 提供的整文档替换入口，校验人声轨非空后走正常 `commit`（触发 `transformCommit`），并重置活动轨、选区、横向滚动与播放头。`applyMidi` / `applyMidiTracks` 内部同样复用它。
- 音符级语言：`StudioNote.language` 已进入发音语言链，优先级为 `syllable.language` → `note.language` → `track.language` → 选项/编辑器缺省语言。混唱时直接写 `note.language` 即可，不要写空 `phonemes` 的 `syllable`（会被视为显式音节未命中而跳过 G2P）。

```ts
const adapter = defineScoreAdapter({
  id: 'demo', label: 'Demo 格式', extensions: ['.demo'],
  parse: (bytes) => parseDemoToCandidates(bytes), // { name, candidates, warnings, ... }
  toDoc: (parsed, sel) => buildStudioDocFromCandidate(parsed, sel?.candidateIds?.[0]),
  fromDoc: (doc, opt) => writeDemoBytes(doc, opt?.trackId),
});
const parsed = await adapter.parse!(bytes);
const next = adapter.toDoc!(parsed, { candidateIds: [parsed.candidates[0].id] });
studio.replaceDoc(next, { warnings: parsed.warnings });
```

## 工程文件（`.osr`）

`.osr` 是工程落盘文件：UTF-8 JSON 文本，顶层结构即 `StudioDoc` v2（`version` 字段兼作文件格式标识，不套额外信封）。读写是纯函数，不绑定文件系统：

```ts
import { writeFileSync, readFileSync } from 'node:fs';
import { deserializeOsr, isOsrFileName, osrFileName, serializeOsr } from '@yungui/omni-score';

// 落盘（Node；浏览器侧把 text 包进 Blob 下载，文件名同样用 osrFileName）
writeFileSync(osrFileName(doc.name), serializeOsr(doc));

// 读取：字符串、Uint8Array 或 ArrayBuffer 均可（如 await file.arrayBuffer()）
const restored = deserializeOsr(readFileSync('song.osr', 'utf8'));
```

- `serializeOsr(doc, { pretty? })`：先按读取同一套规则校验再输出排版（对象逐行缩进、曲线 `values` 等标量数组单行、过长时每行 16 项折行）；`pretty: false` 输出紧凑单行。非有限数字、重复 id 等非法数据直接抛错，不产出坏档。
- `deserializeOsr(input)`：校验并归一化；失败抛带路径的 `osr: <路径>: <原因>`。缺 `curves` 的人声轨补 `emptyCurves(defaultCurveStep(ticksPerBeat))`，不等长曲线按末值（空曲线取 0）补齐到最大长度；未知扩展字段（含旧版 `note.phonemes`）原样保留，新旧版本互读不丢字段。
- `osrFileName(name)` / `isOsrFileName(fileName)` / `OSR_EXTENSION`：清理文件系统非法字符并追加 `.osr`（已有后缀不重复，空名回落 `untitled.osr`）。

## 使用示例

```tsx
'use client';
import dynamic from 'next/dynamic';
import '@yungui/omni-score/style.css';
import { useMemo } from 'react';

const ScoreEditor = dynamic(() => import('@yungui/omni-score/react').then((m) => m.ScoreEditor), { ssr: false });

export default function Page() {
  const backend = useMemo(() => ({
    // 可选：仅在需要由宿主 G2P 解析无显式 syllable.phonemes 的音符时提供
    resolveSyllable(lyric: string, pinyin: string) {
      // 同步发音解析：返回 { pinyin, tokens, unknown }
      return { pinyin: pinyin || lyric, tokens: ['a'], unknown: !pinyin && !lyric };
    },
    async renderSegment({ segment, payload, config, signal, onEvent }) {
      onEvent({ stage: 'render', status: 'running' });
      // 用 payload 组装宿主自己的请求契约，返回波形
      return { samples: new Float32Array(0), sampleRate: 44100 };
    },
  }), []);

  return <ScoreEditor backend={backend} renderConfig={{}} />;
}
```

### `EditorBackend`

| 方法 | 必需 | 说明 |
|---|---|---|
| `resolveSyllable(lyric, pinyin)` | 否 | 同步发音解析；显式 `syllable.phonemes` 模式下可不提供；未就绪时返回 `unknown: true` 即可 |
| `pinyinCandidates?(lyric)` | 否 | 多音字候选（歌词编辑器显示） |
| `prepareVoice?(voiceId, language, report)` | 否 | 声库/词典准备；`voiceId` 或 `language` 变化时调用，上报进度与就绪态 |
| `validateConfig?(config)` | 否 | 配置校验，返回错误文案或 `null` |
| `canRender?(config)` | 否 | 当前是否允许生成音频 / 音素时长预测 |
| `renderDisabledReason?(config, kind)` | 否 | 不可渲染时的提示文案 |
| `renderSegment?(input)` | 否 | 段渲染；缺席即纯编辑模式 |
| `predictDurations?(input)` | 否 | 音素时长预测，返回段内逐音素秒（不含边沿 SP） |
| `fingerprint?(input)` | 否 | 段缓存键；缺省用 `defaultFingerprint(payload, config)` |

`input` 为 `{ segment, payload, config, signal, onEvent }`，`payload` 是中立段载荷。`renderSegment` 返回 `{ samples, sampleRate, log? }`。

### `ScoreEditor` 主要 props

- `backend`：宿主适配器（必填）。
- `initialDoc` / `doc` / `onDocChange`：非受控或受控文档。
- `voiceId` / `language`：变化时触发 `backend.prepareVoice`。
- `renderConfig`：宿主自有渲染配置，原样透传给 `backend` 并参与默认指纹。
- `renderSettingsSlot`：工具栏抽屉“渲染”分组的宿主自定义设置（声库/音色/步数等）。
- `curvePresets`：宿主预置参数曲线描述（`id` / `label` / `min` / `max` / `value` / `color`）。所有预设都会成为可用曲线窗口（即便尚未写入 `track.curves`），并提供同名曲线窗口的默认 `label` / `min` / `max` / `color`；画笔首次写入不存在的曲线时会自动创建。
- `pianoOverlays`：宿主自定义的非交互钢琴窗叠加层（`PianoOverlaySpec[]`：`id` / `slot` / `opacity?` / `render(ctx)`），层不接收事件且自动裁剪到网格区；`slot: 'under-notes'` 位于背景网格之上、音符之下，`slot: 'over-notes'` 位于音符之上，可选 `opacity`（0..1，默认 1）设置叠加层整体不透明度。适合纯绘制的参考线/背景标注层；音高曲线等需要编辑或切换主窗口的曲线叠加请使用 `curveWindows`。
- `curveWindows`：额外接入或覆盖的曲线窗口描述（`CurveWindowSpec[]`），与当前人声轨 `track.curves.curves`、`curvePresets` 派生的曲线窗口合并（同 `id` 覆盖指定字段，其余字段沿用原值；新 `id` 追加）。关键字段：
  - `id`：窗口唯一标识；`label` / `color` / `min` / `max`：展示名、颜色与值域（缺省取同名 preset，再回退 `0..1` 与主题色板）；
  - `yAxis`：`'value'`（默认，按 `min..max` 映射网格高度）或 `'midi'`（叠加在钢琴窗上时按琴键行中心对齐）；
  - `curveId`：绑定的 `track.curves.curves` 曲线 id（缺省等于 `id`），用于默认采样读取与画笔写入；
  - `slot`：叠加在钢琴窗时位于音符之下（`'under-notes'`）还是之上（默认 `'over-notes'`）；
  - `defaultOverlayOn`：未传 `windowGroups` 自动派生默认分组时，默认并入哪些窗口所在的分组（填窗口 `id`）；
  - `readonly`：只读曲线，可显示但不接收画笔写入；
  - `readValues(studio)`：自定义采样读取（返回 `{ stepTick, values }` 或 `null`，不填则读绑定的 `track.curves` 曲线）；
  - `onPaintLine(points, studio)`：自定义画笔提交（松手一次调用，不填则写绑定的曲线并走内置撤销栈）；
  - `render(ctx)`：自定义 Konva 绘制内容（不填则用内置折线/锚点渲染采样）。
- `windowGroups`：窗口分组的下拉列表（`WindowGroup[]`：`id` / `label` / `windowIds` / `mainWindowId`）。`windowIds` 为分组包含的全部窗口 id（`PIANO_ROLL_WINDOW_ID` 或曲线窗口 id），`mainWindowId` 为主窗口——仅表示“当该分组被展示时默认提供信息（默认焦点）的窗口”；首项分组作为初始前台分组。未传时自动派生为“音符窗分组（含 `defaultOverlayOn` 曲线）+ 每个曲线窗口各一组”。
- `restSplitSeconds`：断段休止阈值（秒），缺省 `0.2`。
- `storagePrefix`：本地偏好键前缀（预渲染开关），缺省 `omni-score`。
- `hostError`：宿主侧错误提示（与编辑器错误一起浮层显示）。

### 窗口分组与焦点

- 人声轨主画布以**窗口分组（`WindowGroup`）**为单位在前台展示；`mainWindowId` 只在分组被展示时决定默认提供信息（默认焦点）的窗口，不赋予持久的层级特权。
- 分组已经在前台时，组内 `windowIds` 的全部窗口同时展示在同一画布上，**不区分主窗口和子窗口，只有焦点和非焦点**：没有任何单独的显隐开关，也不改变组成员。
- `TrackBar` 与 `PianoOverview` 之间在人声轨下常驻 32px 高的窗口工具栏：最左边是分组菜单按钮（显示当前分组名），点击展开下拉列表切换前台分组（点击外部或 Esc 收起）。紧邻菜单按钮右侧平铺当前分组的全部窗口 chip（如旋律组为 `音符` `音高`，唱法组为 `能量` `气声`），点击 chip 将焦点切到对应窗口。主画布下方不再挂载底部参数 CurveLane。
- 不透明度统一为：**焦点窗口内容层 0.95（95%），所有非焦点窗口内容层 0.4（40%）**（常量 `FOCUS_OPACITY` / `BLUR_OPACITY`，见 `src/react/window-layers.ts`）；背景网格、琴键、标尺、左侧值轴与播放头不参与淡化。
- 画布左键画笔/编辑手势只作用于当前焦点窗口（焦点在曲线成员时通过手势接管避免误改音符；`readonly: true` 的曲线聚焦时不写入数据也不改音符）。
- 画布宿主按分组构成选择：分组含音符窗口（`PIANO_ROLL_WINDOW_ID`）时由 `PianoRoll` 承载音符并将组内曲线成员叠加其上；纯曲线分组由 `CurveStage` 平级绘制组内全部曲线，左侧值轴范围与水平参考线跟随当前焦点曲线的 `min`/`max`。
- 通过 `curveWindows[].render` 自绘 Konva 节点时，节点自身保持基准不透明度（不要预先乘 0.4/0.95），焦点/非焦点不透明度由外层统一施加。

### 全局预览区

- `ScoreEditor` 在人声轨视图下始终显示 `PianoOverview`；内容按全曲范围固定缩略，并显示播放头。窗口工具栏位于其正上方，窗口分组切换时横向视口（`view.scrollX` / `view.pxPerTick`）与预览框保持同步。
- 交互为纯横向导航：拖动视口框平移、拖动左右边缘缩放时间轴、点击框外定位；不改变纵向滚动或行高。滚轮横向平移，`Ctrl/⌘ + 滚轮` 以指针位置为锚点缩放。
- 独立渲染 `<PianoOverview studio={studio} />` 时左侧留白默认为 0；如需与 `PianoRoll` 的 64px 键盘列对齐，可传 `gutterWidth={64}`。

## 主题

编辑器内部所有颜色走 `--os-*` 自定义属性并带深色默认值；宿主可在容器或祖先上覆盖同名变量接入自己的双主题：

```css
.studio-host {
  --os-bg-surface: var(--bg-surface);
  --os-border-strong: var(--border-strong);
  --os-text-primary: var(--text-primary);
  --os-accent-cyan: var(--accent-cyan);
  /* ... */
}
```

可用变量：`--os-bg-surface` `--os-bg-elevated` `--os-bg-input` `--os-bg-chip` `--os-bg-glass` `--os-border-subtle` `--os-border-strong` `--os-text-primary` `--os-text-secondary` `--os-text-muted` `--os-accent-cyan` `--os-accent-emerald` `--os-accent-amber` `--os-accent-rose` `--os-tone-cyan` `--os-tone-cyan-soft` `--os-shadow-elevated` `--os-canvas`。

## 依赖边界与脚本

- 运行时依赖：`midi-file`（MIDI 解析/导出）。
- peerDependencies（全部 optional，由宿主提供）：`react`、`react-dom`、`konva`、`react-konva`。
- 包内不出现 `fetch`、`/v1/`、认证、词典或 `pinyin-pro`。

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

发布流程：先 `pnpm build && pnpm test`，再发布到 npm；宿主以版本号依赖接入（开发期可用 `file:` / `link:` 本地联调）。
