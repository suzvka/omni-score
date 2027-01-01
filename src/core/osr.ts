/**
 * 工程文件 `.osr` 的序列化与反序列化（纯函数，浏览器 / Node 通用）。
 *
 * `.osr` 是 UTF-8 JSON 文本，顶层即 StudioDoc v2（`version` 字段兼作文件格式标识，不套信封）：
 * - 序列化输出可读排版：对象逐行缩进，纯标量数组（如曲线 values）折行为短行；
 *   写入前先做与读取相同的校验，避免 NaN 等非法值落成 null 悄悄坏档；
 * - 反序列化做结构校验与归一化：字段缺失/类型不符/重复 id 抛带路径的 `osr: ...` 错误；
 *   缺 curves 补空网格、不等长曲线按末值补齐到最大长度；未知扩展字段原样保留
 *   （新旧版本互读不丢字段）。
 */
import {
  defaultCurveStep,
  emptyCurves,
  type AudioClip,
  type AudioTrack,
  type ParamCurve,
  type PhonemeAutomationLayer,
  type PhonemeUserLayer,
  type StudioDoc,
  type StudioNote,
  type StudioTrack,
  type SyllableSpec,
  type VocalCurves,
  type VocalTrack,
} from './types';

/** 工程文件扩展名。 */
export const OSR_EXTENSION = '.osr';

export interface OsrSerializeOptions {
  /** 美化排版（默认 true）；false 输出紧凑单行 JSON。 */
  pretty?: boolean;
}

/** `.osr` 文本或 UTF-8 字节（浏览器 `File.arrayBuffer()` / Node `readFileSync`）。 */
export type OsrInput = string | ArrayBuffer | ArrayBufferView;

const INLINE_ARRAY_LIMIT = 120;
const ARRAY_CHUNK = 16;

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(path: string, message: string): never {
  throw new Error(`osr: ${path}: ${message}`);
}

function readObject(value: unknown, path: string): JsonObject {
  if (!isObject(value)) fail(path, 'must be an object');
  return value;
}

function readString(value: unknown, path: string): string {
  if (typeof value !== 'string') fail(path, 'must be a string');
  return value;
}

function readOptionalString(value: unknown, path: string): string | undefined {
  return value === undefined ? undefined : readString(value, path);
}

function readId(value: unknown, path: string): string {
  const id = readString(value, path);
  if (id === '') fail(path, 'must be a non-empty string');
  return id;
}

function readUniqueId(value: unknown, path: string, seen: Set<string>): string {
  const id = readId(value, path);
  if (seen.has(id)) fail(path, `duplicate id ${JSON.stringify(id)}`);
  seen.add(id);
  return id;
}

function readFinite(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, 'must be a finite number');
  return value;
}

function readNonNegative(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    fail(path, 'must be a finite number >= 0');
  }
  return value;
}

function readPositive(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail(path, 'must be a finite number > 0');
  }
  return value;
}

function readMidi(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 127) {
    fail(path, 'must be a number in [0, 127]');
  }
  return value;
}

function normalizeCurves(raw: unknown, path: string, ticksPerBeat: number): VocalCurves {
  if (raw === undefined || raw === null) return emptyCurves(defaultCurveStep(ticksPerBeat));
  const source = readObject(raw, path);
  const stepTick = readPositive(source.stepTick, `${path}.stepTick`);
  if (!Array.isArray(source.curves)) fail(`${path}.curves`, 'must be an array');
  const seen = new Set<string>();
  const curves: ParamCurve[] = source.curves.map((item, index) => {
    const curvePath = `${path}.curves[${index}]`;
    const curve = readObject(item, curvePath);
    const id = readUniqueId(curve.id, `${curvePath}.id`, seen);
    if (!Array.isArray(curve.values)) fail(`${curvePath}.values`, 'must be an array of numbers');
    const values = curve.values.map((value, valueIndex) => readFinite(value, `${curvePath}.values[${valueIndex}]`));
    return { ...curve, id, values } as ParamCurve;
  });
  return { ...source, stepTick, curves: alignCurveLengths(curves) };
}

/** 所有曲线共用同一网格：不等长时按末值（空曲线取 0）补齐到最大长度，与曲线编辑层归一化一致。 */
function alignCurveLengths(curves: ParamCurve[]): ParamCurve[] {
  const length = curves.reduce((max, curve) => Math.max(max, curve.values.length), 0);
  if (curves.every((curve) => curve.values.length === length)) return curves;
  return curves.map((curve) => {
    const values = curve.values.slice();
    const fill = values.length ? values[values.length - 1] : 0;
    while (values.length < length) values.push(fill);
    return { ...curve, values };
  });
}

function normalizeAutomation(raw: unknown, path: string): PhonemeAutomationLayer {
  const source = readObject(raw, path);
  if (!Array.isArray(source.durations)) fail(`${path}.durations`, 'must be an array of numbers');
  const durations = source.durations.map((value, index) => readNonNegative(value, `${path}.durations[${index}]`));
  const signature = readString(source.signature, `${path}.signature`);
  return { ...source, durations, signature };
}

function normalizeUserLayer(raw: unknown, path: string): PhonemeUserLayer {
  const source = readObject(raw, path);
  const rawOffsets = readObject(source.offsets, `${path}.offsets`);
  const offsets: Record<string, number> = {};
  for (const [key, value] of Object.entries(rawOffsets)) {
    offsets[key] = readFinite(value, `${path}.offsets.${JSON.stringify(key)}`);
  }
  const signature = readString(source.signature, `${path}.signature`);
  return { ...source, offsets, signature };
}

function normalizeSyllable(raw: unknown, path: string): SyllableSpec {
  const source = readObject(raw, path);
  if (!Array.isArray(source.phonemes)) fail(`${path}.phonemes`, 'must be an array of strings');
  const phonemes = source.phonemes.map((token, index) => readString(token, `${path}.phonemes[${index}]`));
  const language = readOptionalString(source.language, `${path}.language`);
  const automation = source.automation === undefined ? undefined : normalizeAutomation(source.automation, `${path}.automation`);
  const user = source.user === undefined ? undefined : normalizeUserLayer(source.user, `${path}.user`);
  return {
    ...source,
    phonemes,
    ...(language !== undefined ? { language } : {}),
    ...(automation !== undefined ? { automation } : {}),
    ...(user !== undefined ? { user } : {}),
  } as SyllableSpec;
}

function normalizeNote(raw: unknown, path: string, seen: Set<string>): StudioNote {
  const source = readObject(raw, path);
  const id = readUniqueId(source.id, `${path}.id`, seen);
  const start = readNonNegative(source.start, `${path}.start`);
  const length = readPositive(source.length, `${path}.length`);
  const midi = readMidi(source.midi, `${path}.midi`);
  const lyric = readString(source.lyric, `${path}.lyric`);
  const pinyin = readString(source.pinyin, `${path}.pinyin`);
  const groupId = readString(source.groupId, `${path}.groupId`);
  const language = readOptionalString(source.language, `${path}.language`);
  const syllable = source.syllable === undefined ? undefined : normalizeSyllable(source.syllable, `${path}.syllable`);
  return {
    ...source,
    id,
    start,
    length,
    midi,
    lyric,
    pinyin,
    groupId,
    ...(language !== undefined ? { language } : {}),
    ...(syllable !== undefined ? { syllable } : {}),
  } as StudioNote;
}

function normalizePhonemeSequences(raw: unknown, path: string): Record<string, number[]> {
  const source = readObject(raw, path);
  const out: Record<string, number[]> = {};
  for (const [key, value] of Object.entries(source)) {
    const entryPath = `${path}[${JSON.stringify(key)}]`;
    if (!Array.isArray(value) || value.length < 2) {
      fail(entryPath, 'must be an array of at least 2 numbers');
    }
    const positions = value.map((item, index) => readFinite(item, `${entryPath}[${index}]`));
    for (let i = 1; i < positions.length; i += 1) {
      if (positions[i]! - positions[i - 1]! < 1e-4) {
        fail(entryPath, 'positions must be strictly increasing with adjacent difference >= 1e-4');
      }
    }
    out[key] = positions;
  }
  return out;
}

function normalizeVocalTrack(
  source: JsonObject,
  path: string,
  id: string,
  name: string,
  ticksPerBeat: number,
): VocalTrack {
  const language = readOptionalString(source.language, `${path}.language`);
  if (!Array.isArray(source.notes)) fail(`${path}.notes`, 'must be an array');
  const seenNotes = new Set<string>();
  const notes = source.notes.map((note, index) => normalizeNote(note, `${path}.notes[${index}]`, seenNotes));
  const curves = normalizeCurves(source.curves, `${path}.curves`, ticksPerBeat);
  const phonemeSequences = source.phonemeSequences === undefined
    ? undefined
    : normalizePhonemeSequences(source.phonemeSequences, `${path}.phonemeSequences`);
  return {
    ...source,
    id,
    kind: 'vocal',
    name,
    ...(language !== undefined ? { language } : {}),
    notes,
    curves,
    ...(phonemeSequences !== undefined ? { phonemeSequences } : {}),
  } as VocalTrack;
}

function normalizeClip(raw: unknown, path: string, seen: Set<string>): AudioClip {
  const source = readObject(raw, path);
  const id = readUniqueId(source.id, `${path}.id`, seen);
  const assetId = readId(source.assetId, `${path}.assetId`);
  const name = readOptionalString(source.name, `${path}.name`);
  const startTick = readNonNegative(source.startTick, `${path}.startTick`);
  const offsetSec = readNonNegative(source.offsetSec, `${path}.offsetSec`);
  const durationSec = readPositive(source.durationSec, `${path}.durationSec`);
  const gain = source.gain === undefined ? undefined : readNonNegative(source.gain, `${path}.gain`);
  return {
    ...source,
    id,
    assetId,
    ...(name !== undefined ? { name } : {}),
    startTick,
    offsetSec,
    durationSec,
    ...(gain !== undefined ? { gain } : {}),
  } as AudioClip;
}

function normalizeAudioTrack(source: JsonObject, path: string, id: string, name: string): AudioTrack {
  if (!Array.isArray(source.clips)) fail(`${path}.clips`, 'must be an array');
  const seenClips = new Set<string>();
  const clips = source.clips.map((clip, index) => normalizeClip(clip, `${path}.clips[${index}]`, seenClips));
  return { ...source, id, kind: 'audio', name, clips } as AudioTrack;
}

function normalizeTrack(raw: unknown, path: string, ticksPerBeat: number, seen: Set<string>): StudioTrack {
  const source = readObject(raw, path);
  const id = readUniqueId(source.id, `${path}.id`, seen);
  const name = readString(source.name, `${path}.name`);
  if (source.kind === 'vocal') return normalizeVocalTrack(source, path, id, name, ticksPerBeat);
  if (source.kind === 'audio') return normalizeAudioTrack(source, path, id, name);
  return fail(`${path}.kind`, 'must be "vocal" or "audio"');
}

/** 校验并归一化任意对象为 StudioDoc（保留未知扩展字段）。 */
function normalizeDoc(raw: unknown): StudioDoc {
  const source = readObject(raw, 'document');
  if (source.version !== 2) {
    fail('version', `unsupported document version ${JSON.stringify(source.version)} (expected 2)`);
  }
  const name = readString(source.name, 'name');
  const tempo = readPositive(source.tempo, 'tempo');
  const ticksPerBeat = readPositive(source.ticksPerBeat, 'ticksPerBeat');
  if (!Array.isArray(source.tracks)) fail('tracks', 'must be an array');
  if (source.tracks.length === 0) fail('tracks', 'must contain at least one track');
  const seenTracks = new Set<string>();
  const tracks = source.tracks.map((track, index) => normalizeTrack(track, `tracks[${index}]`, ticksPerBeat, seenTracks));
  return { ...source, version: 2, name, tempo, ticksPerBeat, tracks } as StudioDoc;
}

function formatScalarArray(items: readonly unknown[], pad: string, childPad: string): string {
  const scalars = items.map((item) => JSON.stringify(item) ?? 'null');
  const inline = `[${scalars.join(', ')}]`;
  if (inline.length <= INLINE_ARRAY_LIMIT) return inline;
  const rows: string[] = [];
  for (let index = 0; index < scalars.length; index += ARRAY_CHUNK) {
    rows.push(scalars.slice(index, index + ARRAY_CHUNK).join(', '));
  }
  return `[\n${childPad}${rows.join(`,\n${childPad}`)}\n${pad}]`;
}

/** 可读 JSON 排版：对象逐行缩进；纯标量数组单行（过长时每行 16 项折行）。 */
function formatJson(value: unknown, depth: number): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  const pad = '  '.repeat(depth);
  const childPad = `${pad}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.every((item) => item === null || typeof item !== 'object')) {
      return formatScalarArray(value, pad, childPad);
    }
    const rows = value.map((item) => `${childPad}${formatJson(item, depth + 1)}`);
    return `[\n${rows.join(',\n')}\n${pad}]`;
  }
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  if (entries.length === 0) return '{}';
  const rows = entries.map(([key, item]) => `${childPad}${JSON.stringify(key)}: ${formatJson(item, depth + 1)}`);
  return `{\n${rows.join(',\n')}\n${pad}}`;
}

function parseOsrJson(text: string): unknown {
  // 字符串入口剥 BOM（TextDecoder 已自动剥离字节流 BOM，这里兜住手工拼接的字符串）
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return JSON.parse(body);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`osr: invalid JSON: ${reason}`);
  }
}

/**
 * 工程 → `.osr` 文本（UTF-8 JSON，末尾带换行）。
 * 先按反序列化同一套规则校验/归一化：非法数据（如非有限数字、重复 id）直接抛错，不产出坏档。
 */
export function serializeOsr(doc: StudioDoc, options: OsrSerializeOptions = {}): string {
  const normalized = normalizeDoc(doc);
  const body = options.pretty === false ? JSON.stringify(normalized) : formatJson(normalized, 0);
  return `${body}\n`;
}

/**
 * `.osr` 文本或字节 → StudioDoc。
 * 校验结构并归一化（缺 curves 补空网格、不等长曲线按末值补齐）；失败抛 `osr: <路径>: <原因>`。
 */
export function deserializeOsr(input: OsrInput): StudioDoc {
  const text = typeof input === 'string' ? input : new TextDecoder().decode(input);
  return normalizeDoc(parseOsrJson(text));
}

/** 工程名 / 文件名 → 落盘用的 `.osr` 文件名：清理文件系统非法字符，已带后缀不重复追加。 */
export function osrFileName(name: string): string {
  const raw = typeof name === 'string' ? name.trim() : '';
  const base = raw
    .replace(/\.osr$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim()
    .slice(0, 120)
    .trim();
  return `${base || 'untitled'}${OSR_EXTENSION}`;
}

/** 文件名是否以 `.osr` 结尾（大小写不敏感）。 */
export function isOsrFileName(fileName: string): boolean {
  return typeof fileName === 'string' && /\.osr$/i.test(fileName.trim());
}
