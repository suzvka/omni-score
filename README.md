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
  /** 显式音素序列边界位置：键 = 段首音符 id（segmentPhonemeSequenceKey），值 = N+1 个相对 segment.startSec 的秒位置（N = 未垫音素块数）。
   * 存在时序列是最高权限真相：音素 i 时长 = positions[i+1] - positions[i]，覆盖 syllable.automation/user 与音符时长预算。 */
  phonemeSequences?: Record<string, number[]>;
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
  lyric: string;        // 音节文本（音节-音素输入）/ 显示标签；不再截成单字
  pinyin: string;       // 旧版汉字-拼音流程兼容字段；核心音节-音素解析不读取
  groupId: string;      // 拖音分组信息（仅分组标签，不合并音节）
  /** 该音符独立绑定的结构化音节（一音符一音节） */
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
- 乐句首尾默认补 100ms SP 边距（首尾本身已是休止则不补）：未编辑段默认走 DS 词（韵母开词、声母随前词）基线，声母落在拍点前、韵母对齐音符起点；`phrasePhonemeBlocks` / `phrasePhonemeLane` 与 `buildPhrasePhonemeLayout` 的 `layout.phonemeDurations` 严格同源（未垫块 1:1 对应 `payload.syllables` 扁平音素）。**一旦拖动任意边界或重写音素，序列本身成为最高权限真相**：编辑器把整段 N+1 个边界位置（`[首外缘, ...内部边界, 末外缘]`，相对 `segment.startSec` 秒）写入 `VocalTrack.phonemeSequences[段首音符id]`，并由 `buildSegmentPayloadDetailed` 透传为 `payload.sequencePositions`、`payload.effective` 改写为相邻位置差。此后：① 音素时长严格 = 相邻位置差，不再做 `unitSeconds` 归一化、DS 权重重分配或 `user.offsets` 比例叠加；② 序列总时长（末右缘 − 首左缘）自由伸缩，可跨出段音符区间伸入句间空隙；③ 写入时同步把各音节分到的序列时长覆写到 `syllable.automation.durations` 并清除 `syllable.user` 旧比例偏移（`setPhonemeSequencePositions` 一步原子完成，兼容 `.osr` 序列化与撤销）；④ 所有内部相邻音素边界（含两侧都是休止的边界）`locked = false`，`min/maxPositionSec` 只由左右相邻边界 ± 最小间距约束。
- 首尾外缘与邻句边界：句首首音素左缘 `headBoundary`（`positionSec = blocks[0].startSec`）与句尾末音素右缘 `tailBoundary`（`positionSec` = 末块右端）恒可拖（有音素块即解锁，不再要求存在垫片 SP）。纯函数 `phrasePhonemeLane` 接受 `headMinPositionSec` / `tailMaxPositionSec`（段相对秒）作为外缘极限；编辑器 `views` 自动用**上一句序列末端位置**（或全局时间 0）与**下一句序列起点位置**填充这两个极限——外缘可跨越大段句间静音自由伸缩，直到撞上相邻句序列的边界即停，任意两句序列永不重叠。拖外缘只改变首/末一个音素的时长，其余所有块位置与时长不动。
- 宿主渲染对齐（重要）：显式 `sequencePositions` 存在时，`layout.phonemeDurations` 为 `[头垫SP, ...序列音素时长, 尾垫SP]`，`layout.headPadSeconds` 表示音频起点相对段起点的负偏移量（`offsetSec` 用 `-layout.headPadSeconds`），使第一个未垫音素在波形时间轴上精确落在 `segment.startSec + positions[0]`；`layout.notes` 各音符 `duration` 之和与 `Σ layout.phonemeDurations` 严格相等。宿主若按段音符总时长截齐波形或强校验 `Σ payload.effective == 段音符总秒`，需改为按序列跨度处理（详见包根外 CouplingRecord 与 `SegmentRenderResult.offsetSec` 约定）。旧 `planPhraseBoundaryPositions` / `planPhraseBoundaryOffset` / `planPhraseAllBoundaryPositions` 仅作为未显式序列的兼容换算函数保留。
- 钢琴窗交互默认值：空白处非追加点击清空选区并关闭歌词编辑（`studio.resetFocus()`）；任何工具下只要按下会进入右缘改时值（与 `canStartNoteResize` 同一判定），悬停即显示 `ew-resize`。
- 音符与音素单向链接（音符级链接组件 `src/core/note-syllable-link.ts`）：人声轨**一音符一音节**，`groupId` 仅作拖音分组标签（`mergeSelection`/`splitSelection` 只改分组信息、`slurGroupsOf` 查询分组），`groupId` 不合并音节也不清空成员歌词。
  1. **创建音符**（`addNotes` / `createNote`）为非空歌词同步创建 `syllable` 并写入 `phonemeSequences` 初始边界：音节总跨度等于音符起止区间、内部音素均分。空歌词保持休止（`rest=true`，不写 `syllable`）；resolver 未命中时也不把占位 `SP` 落盘到 `note.syllable`（payload 内用 `SP` 占位并标 `unknown` 驱动红标提示），由段构建每次动态 `resolve`，词典就绪/语言切换后自动命中恢复。
  2. 创建后音素时长可自由拖边界调整；改音符 `length` **不改变音素时长**；改音符 `start` 使其音节所有边界**刚性平移**而内部时长不变。
  3. **删除音符**连带删除其音节音素，其余音节的每个音素位置不变，空隙按时间轴规则补休止 SP（超断段阈值则分段）并清理孤儿序列 key。
  4. **覆写歌词（音节文本）**（`setLyric`/`fillLyrics`/`patchText`）只重建目标音符音节并把其序列区间重置为 `[音符起点, 音符终点]` 均分（共享边界处只触及相邻那一个共享点，邻居内部边界不动）；`setPinyin` 只写兼容字段不动音节。`setTempo` 之外的缩放耦合已移除。
  5. **覆写音素**（`rewritePhoneme`/`rewriteGroupPhonemeToken`）只换目标 token，不改歌词/拼音/分组，不改任何音素位置与时长，不动其它音节的 syllable 层，也不会因改成多韵母导致跨词组合而拒绝。
- 歌词输入宿主钩子：`EditorBackend.lyricInput` 在单音符歌词录入和批量填词时触发；宿主可在钩子内把汉字转成音节/拼音字符串数组返回，核心将其作为 `note.lyric`（音节）并按音节→音素 `resolveSyllable(syllable, '')` 解析。
- 音符与音素编辑入口分工：**双击音符**只弹出「歌词」单框编辑；**底部音素序列右键非休止实音块**弹出单音素重写浮层（编辑完整 token，如 `en/h`，删掉 `en/` 前缀则回退单元语言），`studio.rewritePhoneme(carrierId, tokenIndex, nextToken)` 提交并保持当前所有音素位置与时长不变（一次撤销）。SP 休止与合成休止块不可右键重写。音素标签用 `phonemeDisplayLabel(token, unitLanguage)` 智能显隐前缀：前缀缺省或与单元语言一致只显本体，否则显 `lang/本体`。
- 音符吸附：不再提供固定档位下拉，只保留自动吸附开关（工具栏“吸附”按钮或快捷键 `Q`）。开启时（`view.snapEnabled = true`）吸附分母 `view.snap` 由 `autoSnapDivision(pxPerTick, ticksPerBeat)` 随缩放自动维护：取屏幕上间距不小于 `AUTO_SNAP_MIN_PX`（12px）的最细时值网格，网格细分线阈值同步为 12px，所见网格即吸附步长；关闭时 `view.snap = 0`（自由移动）。`cycleSnap()` 保留原名但语义改为开关切换。

### 结构化音节与三层音素时长

`omni-score` 不做 G2P，也不绑定具体语言：宿主可直接写 `note.syllable.phonemes`，也可把 `EditorBackend.resolveSyllable` 作为可选发音生产者（显式音素优先，命中时不调用 resolver）。语言优先级为 `syllable.language ?? note.language ?? track.language ?? options.language ?? 'zh'`，并进入默认指纹。

三层模型把“自动先验 / 宿主编辑 / 用户微调”分开存储：

| 层 | 存储 | 说明 |
|---|---|---|
| 原始层 | 不落盘，纯派生 | `defaultUnitDurations(unitSeconds, count)` 20% 保底规则；`unitSeconds` 为音节成员音符秒和 |
| 编辑层 | `syllable.automation = { durations, signature }` | 绝对秒数组 + token/显式语言签名；签名失配失效回原始层；宿主重写不自动清用户层 |
| 用户层 | `syllable.user = { offsets, signature }` | 稀疏边界位移比例（偏移秒 / 左侧单元当前 `unitSeconds`）；音节内部边界只转移相邻音素，跨音节键 `'next'` 只改相邻两音素 |

段级规划器 `planPhonemeDurations(units)` 先按当前单元时值归一化各单元下层基准，再把用户边界位移叠加到绝对位置，左到右单调投影到最小音素时长走廊 `m = min(0.01, T / N)`。优先级从高到低：**显式序列边界位置 `VocalTrack.phonemeSequences`（`payload.sequencePositions`）> 用户层 `user.offsets` > 编辑层 `automation.durations` > 原始层 `unitSeconds` 预算**；存在 `payload.sequencePositions` 时 `effective` 直接取相邻位置差，`userOffsets` 置空，`mergeShortRestUnits` 不再合并掉任何序列块，`buildPhrasePhonemeLayout` / `phrasePhonemeLane` 全部按位置数组直接铺排。

短内部休止合并（纯函数，用于渲染 `state` 契约）：`isShortInteriorRest(durationSec, hasLeftNote, hasRightNote)` 与 `SHORT_REST_MERGE_SECONDS`（`0.2`）定义「左右紧邻非休止音符、自身 `< 0.2s`」口径；`mergeShortRestUnits(notes, payload)` 把满足条件的纯 `SP` 休止并入前一音符（`durSec` 与 `endTick` 同步顺延），从 `members` / `syllables` 剔除对应单元，其 `effective` / `baseEffective` 预算并入前一保留单元末音素，并同步过滤等长的 `userOffsets`（首尾休止、`AP`、相邻其他休止不动）。`buildPhrasePhonemeLayout(notes, payload, { mergeShortRests: true })` 在布局前自动执行该合并，默认 `false`（`payload.sequencePositions` 存在时跳过合并以保护序列块数与位置一一对应）。**渲染与预测必须区分**：`predictDurations` 链路不要合并（保持 `mergeShortRests: false`），否则返回的逐音素时长不再与未合并的 `payload.syllables` 扁平音素 1:1；编辑器 UI 音素条 `phrasePhonemeLane` / `phrasePhonemeBlocks` 始终按未合并视图构建。

宿主/工具写接口（均为纯函数）：

- `applySyllableUnits(doc, inputs, trackId?)`：批量写入 `{ noteIds, phonemes, language?, label? }`，为每个 `noteIds` 中的目标音符独立写入音节副本（不要求整组覆盖、不清除其它音符歌词）；校验非空 token 与 id 唯一存在；签名不变保留各音符自身有效编辑/用户层，不改邻居 `user` 偏移。
- `applyAutomationDurations(doc, slices, trackId?)`：写 `{ carrierId, durations, signature? }` 到编辑层；整批原子校验（长度、有限非负、总和 > 0、签名匹配），保留用户层。
- `setUserBoundaryOffsets(doc, edits, trackId?)`：稀疏写 `{ carrierId, key, offsetRatio }`；`null` 或绝对值 `< 1e-12` 删除键；拒绝越界键和非有限值。
- `setPhonemeSequencePositions(doc, key, positions, trackId?, unitSync?)`：写入（`positions = null` 时删除）`VocalTrack.phonemeSequences[key]`（校验长度 >= 2、有限、相邻差 >= 1e-4）；`unitSync` 传入 `{ carrierId, durations }[]` 时同步覆写对应载体 `syllable.automation.durations` 并删除 `syllable.user`，保证乐谱内的音素时长记录与序列真相一致。
- `clearUserPhonemeOffsets(doc, carrierIds?, trackId?)`：显式重置用户层，不影响编辑层。
- `phonemeUnitSignature(phonemes, language?)`：确定性 token/显式语言签名。
- `rewriteGroupPhonemeToken(doc, { carrierId, tokenIndex, token, basePhonemes?, language?, automationDurations? }, trackId?)`：纯函数替换指定非休止载体的一个音素 token（不改个数、不改已有 `syllable.language`，支持 `lang/` 前缀）；自动重签保留有效 `automation` / `user` 层（或按 `automationDurations` 写入新编辑层），供调用方随后做整段位置恢复；非法 token（空、含空白、本体为空）或纯休止载体抛错。配套的 `splitPhonemeTokenPrefix` / `phonemeDisplayLabel` 统一前缀解析与标签显隐规则。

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

旧版 JSON 的 `note.phonemes: { auto?, edited? }` 仅做运行时兼容读取，新数据只写 `note.syllable`；`setLyric` 覆写目标音符并重建其 `syllable`（保留完整 `trim()` 文本、清 `pinyin`），`setPinyin` 仅作旧字段兼容写入不动音节，`mergeSelection` / `splitSelection` 只改 `groupId` 分组标签。音符级链接统一由 `reconcileSyllableSequences` / `createSyllableForLyric` / `slurGroupsOf` 协调。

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
| `lyricInput?(input)` | 否 | 歌词输入钩子：入参 `{ text, noteIds, trackId }`；返回与 `noteIds` 等长对齐的音节文本数组写入 `lyric` 并重建音节（汉字→拼音宿主可在此转换）；返回 `undefined` 或长度不匹配时沿用默认输入规则 |
| `resolveSyllable(lyric, pinyin)` | 否 | 同步音节→音素解析（链接组件传音节文本与空拼音）；显式 `syllable.phonemes` 模式下可不提供；未就绪时返回 `unknown: true` 即可 |
| `pinyinCandidates?(lyric)` | 否 | 多音字候选查询（保留的兼容接口；当前歌词输入框为单框音节输入，UI 暂不展示候选列表） |
| `prepareVoice?(voiceId, language, report)` | 否 | 声库/词典准备；`voiceId` 或 `language` 变化时调用，上报进度与就绪态 |
| `validateConfig?(config)` | 否 | 配置校验，返回错误文案或 `null` |
| `canRender?(config)` | 否 | 当前是否允许生成音频 / 音素时长预测 |
| `renderDisabledReason?(config, kind)` | 否 | 不可渲染时的提示文案 |
| `renderSegment?(input)` | 否 | 段渲染；缺席即纯编辑模式 |
| `predictDurations?(input)` | 否 | 音素时长预测，返回段内逐音素秒（不含边沿 SP） |
| `fingerprint?(input)` | 否 | 段缓存键；缺省用 `defaultFingerprint(payload, config)` |
| `onAudioReady?(listener)` | 否 | 统一“音频就绪”事件订阅：宿主在可播放音频就绪/撤销时调用 `listener(AudioReadyEvent)`，返回可选退订函数 `() => void` |

`input` 为 `{ segment, payload, config, signal, onEvent }`，`payload` 是中立段载荷。`renderSegment` 返回 `{ samples, sampleRate, log? }`。

**统一“音频就绪”接口**：就绪语义是“当前活跃轨道中某段已经有可播放的音频，不在乎来源”。宿主通过 `backend.onAudioReady(listener)` 订阅并主动调用 `listener({ trackId?, segmentIndex, audio })` 下发事件：
- `trackId` 省略时作用于当前活跃轨道；指定非活跃轨道时只写入该轨的就绪桶，切到该轨后再排进播放器，不同轨道的就绪状态互不影响。
- `segmentIndex` 为 `Segment.index`（在目标轨道内定位段）；`audio` 为 `{ samples, sampleRate, offsetSec?, fingerprint? }` 携带真实可播放 PCM，`audio: null` 表示撤销该段就绪。条目带 `fingerprint` 时仍做内容新鲜度校验（内部 `renderSegment` 完成也汇入同一入口并自带指纹）；省略 `fingerprint` 表示宿主自行负责该段新鲜度。
- 段状态色带（标尺下方 `SEG_H` 色带）只由状态机 `AudioReadyStatus` 驱动：`'ready'` 用 `statusSuccess`（绿）、`'notReady'` 用 `statusWarning`（橙），状态迁移纯函数 `transitionAudioReady` / `audioReadyPlayable` 从包根导出，后续可在联合类型与迁移函数中扩展更多状态。
- 没有 `backend.renderSegment` 的宿主也可仅靠推送音频播放：只要目标段已有就绪音频即可开播；播放中撞上未就绪段会暂停等待，宿主后续推送该段 PCM 会自动续播。

### `ScoreEditor` 主要 props

- `backend`：宿主适配器（必填）。
- `initialDoc` / `doc` / `onDocChange`：非受控或受控文档。
- `activeTrackId` / `defaultActiveTrackId` / `onActiveTrackChange`：当前活跃轨的受控/非受控选择与切换回调。
- **ScoreEditor 不内嵌轨道栏**：内部不再渲染 `TrackBar`，也不在当前轨为音频轨时内嵌 `AudioTrackEditor` 切换页；需要轨道栏时由宿主在编辑器外部自行排版（`TrackBar` 已改为纯受控组件继续从 `@yungui/omni-score/react` 导出）：
  ```tsx
  <TrackBar tracks={doc.tracks} activeTrackId={activeTrackId}
    onSelectTrack={setActiveTrackId}
    onAddVocalTrack={...} onAddAudioTrack={...}
    onRenameTrack={...} onRemoveTrack={...} />
  <ScoreEditor doc={doc} onDocChange={setDoc} activeTrackId={activeTrackId} ... />
  ```
  `TrackBar` 的 `onSelectTrack` / `onRenameTrack` / `onRemoveTrack` / `onAddVocalTrack` / `onAddAudioTrack` 均为可选回调，不传则不显示对应操作按钮。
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
  - **三层从属与禁止跨层访问**：严格遵循 `轨道 → 曲线组（WindowGroup）→ 曲线`。曲线组归属当前轨道，从轨道取曲线网格与发声区间；曲线层（`CurveStage`、`CurveWindowContent`、`render(ctx)`）只接收曲线组下发的数据与回调，不接触轨道对象或完整 `Studio`（`CurveWindowContext` 不含 `studio`，`CurveStage` 也不接收 `studio` prop）。
  - `readValues(scope)`：自定义采样读取（`scope` 为 `CurveGroupScope`，返回 `{ stepTick, values }` 或 `null`，不填则读所属轨道绑定的 `track.curves` 曲线）；
  - `onPaintLine(points, scope)`：自定义画笔提交（松手一次调用，`scope` 为 `CurveGroupScope`，不填则写所属轨道绑定的曲线并走内置撤销栈）；
  - `render(ctx)`：自定义 Konva 绘制内容（`ctx.samples` 为组层预解析的 `{ stepTick, values }`，不填则用内置折线/锚点渲染采样）；
  - `visibility`：基于时间轴的显示/隐藏策略（缺省常显，详见下文「时间轴显隐策略与发声位置」）。

- **时间轴显隐策略与发声位置**：
  - `CurveWindowSpec.visibility` 类型为 `CurveVisibilityPolicy`：`{ type: 'sounding' }`（仅在发声区间显示）、`{ type: 'intervals'; intervals }`（仅在给定 tick 区间显示）或函数 `(ctx: { scope, soundingIntervals }) => TickInterval[]`（自定义返回可见区间集合）。策略挂在子窗口定义上，无论作为叠加层画在钢琴窗（`PianoRoll` 路径）还是作为成员显示在纯曲线组（`CurveStage` 路径）都一致生效；同一策略只控制显示，不修改曲线数据、不拦截画笔写入或手笔预览。
  - **发声位置（不落盘，实时派生）**：`studio.soundingIntervals` 返回当前人声轨升序互不相交的 `{ from, to }[]`（tick 区间），由当前 `views[].blocks` 中 `!block.rest` 且 `!isPhrasePauseToken(block.token)`（裸 `SP`/`AP` 及 `lang/SP`、`lang/AP` 等前缀形式均排除）的音素块换算合并而成；换算基准与画布音素块一致（`segment.startTick + secToTick(block.startSec, tempo, ppq)`），拖动音素边界/外缘、改音素 token 后即时重算。纯函数 `soundingTickIntervalsFromSegments(segments, tempo, ticksPerBeat)` 与 `TickInterval` 类型从核心包根导出。
  - 内置默认折线与锚点（`CurveWindowContent`）在可见区间之外完全断开留空，并在区间起止边缘按相邻采样值线性插值收口（不跨静音空隙连线，断点不偏移一个 `stepTick`）。自定义 `render(ctx)` 可通过 `ctx.visibleIntervals`（`null` = 常显，数组 = 可见区间）自行消费；配套纯工具 `resolveCurveVisibleIntervals`、`clipPointsToTickIntervals`、`isTickInIntervals` 已从 `@yungui/omni-score/react` 导出。
  - 示例：让旋律组里的 `pitch` 子窗口只在发声部分显示音高曲线——在 `curveWindows` 给该曲线窗口加 `visibility: { type: 'sounding' }`（playground 的 `pitch` 即按此配置）。
- `windowGroups`：窗口分组的下拉列表（`WindowGroup[]`：`id` / `label` / `windowIds` / `mainWindowId`）。`windowIds` 为分组包含的全部窗口 id（`PIANO_ROLL_WINDOW_ID` 或曲线窗口 id），`mainWindowId` 为主窗口——仅表示“当该分组被展示时默认提供信息（默认焦点）的窗口”；首项分组作为初始前台分组。未传时自动派生为“音符窗分组（含 `defaultOverlayOn` 曲线）+ 每个曲线窗口各一组”。
- `restSplitSeconds`：断段休止阈值（秒），缺省 `0.2`。
- `storagePrefix`：本地偏好键前缀（预渲染开关），缺省 `omni-score`。
- `hostError`：宿主侧错误提示（与编辑器错误一起浮层显示）。

### 窗口分组与焦点

- 人声轨主画布以**窗口分组（`WindowGroup`）**为单位在前台展示；`mainWindowId` 只在分组被展示时决定默认提供信息（默认焦点）的窗口，不赋予持久的层级特权。
- 分组已经在前台时，组内 `windowIds` 的全部窗口同时展示在同一画布上，**不区分主窗口和子窗口，只有焦点和非焦点**：没有单独的窗口级开关，也不改变组成员（子窗口自身若配置了 `CurveWindowSpec.visibility` 时间轴策略，则在策略允许的时间段内显示内容）。
- `WindowBar`（窗口工具栏）在 `PianoOverview` 正上方常驻（32px 高；`ScoreEditor` 上方不再内嵌 `TrackBar`）：最左边是分组菜单按钮（显示当前分组名），点击展开下拉列表切换前台分组（点击外部或 Esc 收起）。紧邻菜单按钮右侧平铺当前分组的全部窗口 chip（如旋律组为 `音符` `音高`，唱法组为 `能量` `气声`），点击 chip 将焦点切到对应窗口。主画布下方不再挂载底部参数 CurveLane。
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
