/**
 * 结构化音素单元与三层时长模型（原始 / 编辑 / 用户）测试。
 */
import { describe, expect, it } from 'vitest';
import {
  NEXT_BOUNDARY_KEY,
  PADDING_BASE,
  applyAutomationDurations,
  applySyllableUnits,
  boundaryKey,
  buildSegmentPayload,
  buildSegmentPayloadDetailed,
  clearUserPhonemeOffsets,
  defaultFingerprint,
  defaultUnitDurations,
  emptyDoc,
  emptyVocalTrack,
  groupViews,
  isValidBoundaryKey,
  mapNotes,
  mergeSelection,
  patchNotes,
  phonemeBlocks,
  phonemeUnitSignature,
  planPhonemeDurations,
  resolveTimeline,
  resizeNote,
  setLyric,
  setPinyin,
  setTempo,
  setUserBoundaryOffsets,
  splitSelection,
  splitSegments,
  validAutomationLayer,
  validUserOffsets,
  type PhonemePlanInputUnit,
  type Segment,
  type StudioDoc,
  type StudioNote,
  type SyllableResolver,
} from '../src/index';

const TICKS_PER_SEC = 960; // 120 BPM / 480 PPQ
const FULL = { from: 0, to: Number.MAX_SAFE_INTEGER };

function mk(id: string, startSec: number, durSec: number, lyric = '', extra: Partial<StudioNote> = {}): StudioNote {
  return {
    id,
    start: Math.round(startSec * TICKS_PER_SEC),
    length: Math.round(durSec * TICKS_PER_SEC),
    midi: 60,
    lyric,
    pinyin: '',
    groupId: id,
    ...extra,
  };
}

function docWith(notes: StudioNote[], language?: string): StudioDoc {
  return { ...emptyDoc('t'), tracks: [emptyVocalTrack('vocal', { id: 'v1', notes, language })] };
}

function notesOf(doc: StudioDoc): StudioNote[] {
  const track = doc.tracks[0];
  return track?.kind === 'vocal' ? track.notes : [];
}

function segmentOf(doc: StudioDoc): Segment {
  const [segment] = splitSegments(resolveTimeline(doc, FULL.from, FULL.to), 10);
  if (!segment) throw new Error('expected a segment');
  return segment;
}

function detailedOf(
  doc: StudioDoc,
  resolve?: SyllableResolver,
  options: Parameters<typeof buildSegmentPayload>[2] = {},
) {
  return buildSegmentPayloadDetailed(segmentOf(doc), resolve, options);
}

function payloadOf(doc: StudioDoc, resolve?: SyllableResolver, options: Parameters<typeof buildSegmentPayload>[2] = {}) {
  return detailedOf(doc, resolve, options).payload;
}

const near = (actual: number, expected: number, eps = 1e-9): void => {
  expect(Math.abs(actual - expected)).toBeLessThan(eps);
};

const nearEach = (actual: readonly number[], expected: readonly number[], eps = 1e-9): void => {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, index) => near(value, expected[index]!, eps));
};

const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);

function expectValidDurations(effective: readonly number[], totalSeconds: number): void {
  expect(effective.every((value) => Number.isFinite(value) && value >= 0)).toBe(true);
  near(sum(effective), totalSeconds, 1e-8);
}

const resolver: SyllableResolver = (lyric, pinyin) => {
  const key = pinyin || lyric;
  const tokens = key === 'xian' || lyric === '先'
    ? ['x', 'ian']
    : key === 'ni' || lyric === '你'
      ? ['n', 'i']
      : lyric === '好'
        ? ['h', 'ao']
        : [];
  return { pinyin: key, tokens, unknown: tokens.length === 0 };
};

const forbiddenResolver: SyllableResolver = () => {
  throw new Error('resolver must not be called when explicit syllable.phonemes exists');
};

function unit(
  carrierId: string | null,
  phonemes: string[],
  unitSeconds: number,
  extra: Partial<PhonemePlanInputUnit> = {},
): PhonemePlanInputUnit {
  return { carrierId, phonemes, unitSeconds, ...extra };
}

function syllableDoc(phonemes = ['a', 'b', 'c']): StudioDoc {
  return docWith([mk('n1', 0, 1, '啊', { syllable: { phonemes } })]);
}

describe('defaultUnitDurations（原始层 20% 规则，不落盘）', () => {
  it('单音素 = 全部单元时值', () => {
    expect(defaultUnitDurations(0.5, 1)).toEqual([0.5]);
  });

  it('n≤5：前 n-1 各 20%，末项拿剩余', () => {
    const values = defaultUnitDurations(1, 3);
    near(values[0], 0.2);
    near(values[1], 0.2);
    near(values[2], 0.6);
    near(sum(values), 1);
  });

  it('n>5：等比缩放为均分', () => {
    const values = defaultUnitDurations(1.2, 6);
    for (const value of values) near(value, 0.2);
    near(sum(values), 1.2);
  });
});

describe('签名与层校验', () => {
  it('phonemeUnitSignature distinguishes tokens and explicit language', () => {
    expect(phonemeUnitSignature(['zh/n', 'zh/i'])).toBe(JSON.stringify(['', 'zh/n', 'zh/i']));
    expect(phonemeUnitSignature(['zh/n', 'zh/i'], 'zh')).toBe(JSON.stringify(['zh', 'zh/n', 'zh/i']));
    expect(phonemeUnitSignature(['zh/n', 'zh/i'], 'zh')).not.toBe(phonemeUnitSignature(['zh/m', 'zh/i'], 'zh'));
    expect(validAutomationLayer({ durations: [0.2, 0.3], signature: 'sig' }, 2, 'sig')).toBe(true);
    expect(validAutomationLayer({ durations: [0.2], signature: 'sig' }, 2, 'sig')).toBe(false);
    expect(validAutomationLayer({ durations: [0.2, 0.3], signature: 'other' }, 2, 'sig')).toBe(false);
    expect(validAutomationLayer({ durations: [0, 0], signature: 'sig' }, 2, 'sig')).toBe(false);
    expect(validAutomationLayer({ durations: [-1, 1], signature: 'sig' }, 2, 'sig')).toBe(false);
    expect(validAutomationLayer({ durations: [1, Number.NaN], signature: 'sig' }, 2, 'sig')).toBe(false);
  });

  it('boundary keys and sparse user offsets are validated per phoneme count', () => {
    expect(boundaryKey(0)).toBe('0');
    expect(isValidBoundaryKey('0', 3)).toBe(true);
    expect(isValidBoundaryKey('1', 3)).toBe(true);
    expect(isValidBoundaryKey('2', 3)).toBe(false);
    expect(isValidBoundaryKey('-1', 3)).toBe(false);
    expect(isValidBoundaryKey('01', 3)).toBe(false);
    expect(isValidBoundaryKey(NEXT_BOUNDARY_KEY, 1)).toBe(true);
    expect(isValidBoundaryKey(NEXT_BOUNDARY_KEY, 0)).toBe(false);
    expect(validUserOffsets(
      { offsets: { '0': 0.1, '1': 1e-13, '2': 0.2, next: 0.3, bad: 5 }, signature: 's' },
      3,
      's',
    )).toEqual({ '0': 0.1, next: 0.3 });
    expect(validUserOffsets({ offsets: { '0': 0.1 }, signature: 'old' }, 3, 's')).toEqual({});
  });
});

describe('planPhonemeDurations（三层求解与投影）', () => {
  it('原始层按各单元时值派生，并给出完整边界元数据', () => {
    const plan = planPhonemeDurations([unit('a', ['x', 'ian'], 1.5), unit('b', ['n', 'i'], 0.5)]);
    nearEach(plan.units[0]!, [0.3, 1.2]);
    nearEach(plan.units[1]!, [0.1, 0.4]);
    nearEach(plan.effective, [0.3, 1.2, 0.1, 0.4]);
    expect(plan.boundaries).toHaveLength(3);
    const [b0, b1, b2] = plan.boundaries;
    expect(b0).toMatchObject({ ownerCarrierId: 'a', key: '0', refSeconds: 1.5, offsetRatio: 0, locked: false });
    expect(b1).toMatchObject({ ownerCarrierId: 'a', key: NEXT_BOUNDARY_KEY, refSeconds: 1.5, offsetRatio: 0, locked: false });
    expect(b2).toMatchObject({ ownerCarrierId: 'b', key: '0', refSeconds: 0.5, offsetRatio: 0, locked: false });
    near(b0!.basePositionSec, 0.3);
    near(b0!.positionSec, 0.3);
    near(b1!.basePositionSec, 1.5);
    near(b1!.positionSec, 1.5);
    near(b2!.basePositionSec, 1.6);
    near(b2!.positionSec, 1.6);
  });

  it('编辑层（automation）优先于原始层，并按签名/长度/数值校验后归一到当前 unitSeconds', () => {
    const sig = phonemeUnitSignature(['x', 'ian']);
    const planWith = (automation?: { durations: number[]; signature: string }) => planPhonemeDurations([
      unit('a', ['x', 'ian'], 1.5, {
        plan: { phonemes: ['x', 'ian'], ...(automation ? { automation } : {}) },
      }),
      unit('b', ['n', 'i'], 0.5),
    ]);
    const normalized = planWith({ durations: [0.6, 0.6], signature: sig });
    nearEach(normalized.effective, [0.75, 0.75, 0.1, 0.4]);
    expectValidDurations(normalized.effective, 2);
    // 签名失配 / 长度失配 / 非法值都退回原始层
    nearEach(planWith({ durations: [0.6, 0.6], signature: 'stale' }).effective, [0.3, 1.2, 0.1, 0.4]);
    nearEach(planWith({ durations: [0.6], signature: sig }).effective, [0.3, 1.2, 0.1, 0.4]);
    nearEach(planWith({ durations: [-0.1, 1.6], signature: sig }).effective, [0.3, 1.2, 0.1, 0.4]);
    // 显式语言参与签名：缺语言签名的编辑层失效
    const langMismatch = planPhonemeDurations([
      unit('a', ['x', 'ian'], 1.5, {
        plan: { phonemes: ['x', 'ian'], language: 'zh', automation: { durations: [0.6, 0.6], signature: sig } },
      }),
      unit('b', ['n', 'i'], 0.5),
    ]);
    nearEach(langMismatch.effective, [0.3, 1.2, 0.1, 0.4]);
    // 存储预算漂移（和 != 当前 unitSeconds）时归一到当前时值
    const drifted = planPhonemeDurations([
      unit('a', ['a', 'b'], 0.5, {
        plan: {
          phonemes: ['a', 'b'],
          automation: { durations: [0.7, 0.3], signature: phonemeUnitSignature(['a', 'b']) },
        },
      }),
    ]);
    nearEach(drifted.effective, [0.35, 0.15]);
    expectValidDurations(drifted.effective, 0.5);
  });

  it('用户层内部边界：相邻转移、单元总和不变', () => {
    const sig = phonemeUnitSignature(['a', 'b']);
    const plan = planPhonemeDurations([
      unit('A', ['a', 'b'], 1, {
        plan: { phonemes: ['a', 'b'], user: { offsets: { '0': 0.1 }, signature: sig } },
      }),
      unit('B', ['c', 'd'], 1),
    ]);
    // 基准 A=[.2,.8] B=[.2,.8]；内部边界右移 0.1*1s → A 相邻转移，B 不变
    nearEach(plan.units[0]!, [0.3, 0.7]);
    nearEach(plan.units[1]!, [0.2, 0.8]);
    near(sum(plan.units[0]!), 1);
    nearEach(plan.effective, [0.3, 0.7, 0.2, 0.8]);
    expect(plan.boundaries[0]).toMatchObject({
      ownerCarrierId: 'A', key: '0', offsetRatio: 0.1, refSeconds: 1, basePositionSec: 0.2,
    });
    near(plan.boundaries[0]!.positionSec, 0.3);
  });

  it('跨音节共享边界只改相邻两音素，run 末尾 next 偏移不生效', () => {
    const plan = planPhonemeDurations([
      unit('A', ['a', 'b'], 1, {
        plan: {
          phonemes: ['a', 'b'],
          user: { offsets: { [NEXT_BOUNDARY_KEY]: -0.1 }, signature: phonemeUnitSignature(['a', 'b']) },
        },
      }),
      unit('B', ['c', 'd'], 1, {
        plan: {
          phonemes: ['c', 'd'],
          user: { offsets: { [NEXT_BOUNDARY_KEY]: 0.5 }, signature: phonemeUnitSignature(['c', 'd']) },
        },
      }),
    ]);
    // 基准 [.2,.8,.2,.8]；共享边界左移 0.1 → A 末 -0.1、B 首 +0.1，其余不动，run 末尾 next 忽略
    nearEach(plan.effective, [0.2, 0.7, 0.3, 0.8]);
    expectValidDurations(plan.effective, 2);
    expect(plan.boundaries[1]).toMatchObject({
      ownerCarrierId: 'A', key: NEXT_BOUNDARY_KEY, basePositionSec: 1, refSeconds: 1, offsetRatio: -0.1,
    });
    near(plan.boundaries[1]!.positionSec, 0.9);
    // 边界合法拖动范围围绕当前位置，且单调不交叠
    for (const boundary of plan.boundaries) {
      expect(boundary.minPositionSec).toBeLessThanOrEqual(boundary.positionSec + 1e-9);
      expect(boundary.positionSec).toBeLessThanOrEqual(boundary.maxPositionSec + 1e-9);
      expect(boundary.maxPositionSec).toBeGreaterThanOrEqual(boundary.minPositionSec);
    }
  });

  it('与休止相邻的边界锁定，休止不参与边界偏移', () => {
    const plan = planPhonemeDurations([
      unit('A', ['a', 'b'], 1),
      unit(null, ['SP'], 0.5, { rest: true }),
      unit('B', ['c', 'd'], 1),
    ]);
    nearEach(plan.effective, [0.2, 0.8, 0.5, 0.2, 0.8]);
    expectValidDurations(plan.effective, 2.5);
    expect(plan.boundaries.map((boundary) => boundary.locked)).toEqual([false, true, true, false]);
    expect(plan.boundaries[1]).toMatchObject({ ownerCarrierId: null, key: '', locked: true });
    expect(plan.boundaries[2]).toMatchObject({ ownerCarrierId: null, key: '', locked: true });
    expect(plan.boundaries[1]!.minPositionSec).toBe(plan.boundaries[1]!.positionSec);
    expect(plan.boundaries[1]!.maxPositionSec).toBe(plan.boundaries[1]!.positionSec);
  });

  it('极端/脏用户偏移被单调投影到最小时长走廊，段总秒严格守恒', () => {
    const sig = phonemeUnitSignature(['a', 'b', 'c']);
    const plan = planPhonemeDurations([
      unit('A', ['a', 'b', 'c'], 1, {
        plan: { phonemes: ['a', 'b', 'c'], user: { offsets: { '0': 10, '1': -10 }, signature: sig } },
      }),
      unit('B', ['d', 'e'], 1),
    ]);
    // T=2, N=5, m=0.01：投影后全部贴着右侧走廊
    nearEach(plan.effective, [1.96, 0.01, 0.01, 0.01, 0.01]);
    expectValidDurations(plan.effective, 2);
    expect(plan.effective.every((value) => value >= 0.01 - 1e-12)).toBe(true);
    expect(plan.boundaries.every((boundary) => boundary.minDurationSec === 0.01)).toBe(true);
  });

  it('旧版 note.phonemes.auto/edited 兼容迁移：比例换算并走同一投影', () => {
    const auto = planPhonemeDurations([
      unit('a', ['x', 'ian'], 1.5, { legacyPlan: { auto: [0.6, 0.6] } }),
      unit('b', ['n', 'i'], 0.5),
    ]);
    nearEach(auto.effective, [0.75, 0.75, 0.1, 0.4]);
    expectValidDurations(auto.effective, 2);

    const edited = planPhonemeDurations([
      unit('a', ['x', 'ian'], 1.5, { legacyPlan: { edited: [0.4, 1.1] } }),
      unit('b', ['n', 'i'], 0.5),
    ]);
    nearEach(edited.effective, [0.4, 1.1, 0.1, 0.4]);
    expectValidDurations(edited.effective, 2);

    const dirty = planPhonemeDurations([
      unit('a', ['x', 'ian'], 1.5, { legacyPlan: { edited: [5, 1] } }),
      unit('b', ['n', 'i'], 0.5),
    ]);
    expectValidDurations(dirty.effective, 2);
    expect(dirty.effective.every((value) => value >= 0.01 - 1e-12)).toBe(true);
  });
});

describe('buildSegmentPayload（显式音节 / 未知 / 语言）', () => {
  it('显式 syllable.phonemes 无需 resolver 即可构建载荷且 lyric 不截断', () => {
    const notes = [
      mk('n1', 0, 1.5, '先', { groupId: 'g1', syllable: { phonemes: ['zh/x', 'zh/ian'], language: 'zh' } }),
      mk('n2', 1.5, 0.5, '你', { groupId: 'g2', syllable: { phonemes: ['zh/n', 'zh/i'], language: 'zh' } }),
    ];
    const doc = docWith(notes);
    const detailed = detailedOf(doc, forbiddenResolver);
    const { payload, plan } = detailed;
    expect(payload.unknown).toEqual([]);
    expect(payload.syllables.map((syllable) => syllable.phonemes)).toEqual([
      ['zh/x', 'zh/ian'],
      ['zh/n', 'zh/i'],
    ]);
    expect(payload.syllables.every((syllable) => syllable.language === 'zh' && !syllable.unknown)).toBe(true);
    expect(payload.syllables[0]!.lyric).toBe('先');
    nearEach(payload.effective, [0.3, 1.2, 0.1, 0.4]);
    expectValidDurations(payload.effective, 2);
    expect(plan.boundaries).toHaveLength(3);
    // 不传 resolver 同样可构建
    expect(buildSegmentPayload(segmentOf(doc), undefined).unknown).toEqual([]);
  });

  it('显式音节优先于 resolver；无 syllable 时才回退 resolver', () => {
    const explicit = docWith([
      mk('n1', 0, 0.5, '你', { syllable: { phonemes: ['zh/explicit'], language: 'zh' } }),
      mk('n2', 0.5, 0.5, '好'),
    ]);
    const { payload } = detailedOf(explicit, (lyric) => (
      lyric === '好'
        ? { pinyin: 'hao', tokens: ['zh/h', 'zh/ao'], unknown: false }
        : forbiddenResolver(lyric, '')
    ));
    expect(payload.syllables.map((syllable) => syllable.phonemes)).toEqual([['zh/explicit'], ['zh/h', 'zh/ao']]);
    expect(payload.unknown).toEqual([]);
  });

  it('空 phonemes 视为非法并标 unknown（进入队列过滤条件），拖音仍按整组时值规划', () => {
    const doc = docWith([
      mk('n1', 0, 1, '空', { syllable: { phonemes: [] } }),
      mk('n2', 1, 1, '好', { syllable: { phonemes: ['zh/h', 'zh/ao'], language: 'zh' } }),
    ]);
    const { payload } = detailedOf(doc);
    expect(payload.unknown).toEqual(['空']);
    expect(payload.syllables[0]).toMatchObject({ phonemes: ['SP'], unknown: true, language: 'zh' });
    expect(payload.syllables[1]).toMatchObject({
      phonemes: ['zh/h', 'zh/ao'], language: 'zh', unknown: false,
    });
    nearEach(payload.effective, [1, 0.2, 0.8]);

    // 拖音组：单元时值 = 成员音符 durSec 之和
    const drag = docWith([
      mk('m1', 0, 0.5, '你', { groupId: 'g3', syllable: { phonemes: ['zh/n', 'zh/i'], language: 'zh' } }),
      mk('m2', 0.5, 0.5, '', { groupId: 'g3' }),
    ]);
    const dragPayload = payloadOf(drag);
    expect(dragPayload.members).toEqual([['m1', 'm2']]);
    nearEach(dragPayload.effective, [0.2, 0.8]);
    expectValidDurations(dragPayload.effective, 1);
  });

  it('旧版 note.phonemes 仅兼容读取，不反写新字段', () => {
    const legacyNote = { ...mk('n1', 0, 1.5, '先'), phonemes: { edited: [0.4, 1.1] } } as StudioNote;
    const doc = docWith([legacyNote, mk('n2', 1.5, 0.5, '你')]);
    const { payload } = detailedOf(doc, resolver, { language: 'zh' });
    nearEach(payload.effective, [0.4, 1.1, 0.1, 0.4]);
    expectValidDurations(payload.effective, 2);
    expect(notesOf(doc)[0]!.syllable).toBeUndefined();
    (notesOf(doc)[0] as StudioNote & { phonemes?: unknown }).phonemes = { edited: [5, 1] };
    const dirty = payloadOf(doc, resolver, { language: 'zh' });
    expectValidDurations(dirty.effective, 2);
  });

  it('语言优先级：syllable.language > trackLanguage > options.language > 内置 zh', () => {
    const plain = [mk('n1', 0, 1, 'a', { syllable: { phonemes: ['a'] } })];
    const tagged = [mk('n1', 0, 1, 'a', { syllable: { phonemes: ['a'], language: 'JA' } })];
    expect(payloadOf(docWith(plain)).syllables[0]!.language).toBe('zh');
    expect(payloadOf(docWith(plain), undefined, { language: 'en' }).syllables[0]!.language).toBe('en');
    expect(payloadOf(docWith(plain), undefined, { language: 'en', trackLanguage: 'FR' }).syllables[0]!.language)
      .toBe('fr');
    expect(payloadOf(docWith(tagged), undefined, { language: 'en', trackLanguage: 'fr' }).syllables[0]!.language)
      .toBe('ja');
    // 回退 resolver 的单元同样拿到轨道默认语言
    const fallback = payloadOf(docWith([mk('n1', 0, 1, '先')]), resolver, {
      language: 'zh',
      trackLanguage: 'en',
    });
    expect(fallback.syllables[0]).toMatchObject({ phonemes: ['x', 'ian'], language: 'en' });
  });

  it('defaultFingerprint 随语言或 token 变化（即使 effective 相同）', () => {
    const config = { steps: 10 };
    const base = payloadOf(docWith([mk('n1', 0, 1, 'a', { syllable: { phonemes: ['a'] } })]));
    const baseFp = defaultFingerprint(base, config);
    const langChanged = payloadOf(docWith([
      mk('n1', 0, 1, 'a', { syllable: { phonemes: ['a'], language: 'en' } }),
    ]));
    const tokenChanged = payloadOf(docWith([
      mk('n1', 0, 1, 'a', { syllable: { phonemes: ['b'] } }),
    ]));
    nearEach(base.effective, [1]);
    nearEach(langChanged.effective, [1]);
    nearEach(tokenChanged.effective, [1]);
    expect(defaultFingerprint(langChanged, config)).not.toBe(baseFp);
    expect(defaultFingerprint(tokenChanged, config)).not.toBe(baseFp);
  });
});

describe('宿主三层写接口（automation / user）', () => {
  it('编辑层存绝对秒+签名；宿主重算保留用户层，用户层稀疏覆盖且可清', () => {
    const id = 'n1';
    let doc = syllableDoc(['a', 'b', 'c']);
    const sig = phonemeUnitSignature(['a', 'b', 'c']);
    doc = setUserBoundaryOffsets(doc, [{ carrierId: id, key: '0', offsetRatio: 0.05 }]);
    doc = setUserBoundaryOffsets(doc, [{ carrierId: id, key: '1', offsetRatio: 0.02 }]);
    expect(notesOf(doc)[0]!.syllable?.user).toEqual({
      offsets: { '0': 0.05, '1': 0.02 },
      signature: sig,
    });
    // 重复写同键覆盖而不增长
    doc = setUserBoundaryOffsets(doc, [{ carrierId: id, key: '0', offsetRatio: 0.1 }]);
    expect(Object.keys(notesOf(doc)[0]!.syllable!.user!.offsets)).toHaveLength(2);
    // 近似 0 / null 删除键
    doc = setUserBoundaryOffsets(doc, [
      { carrierId: id, key: '1', offsetRatio: 1e-13 },
      { carrierId: id, key: '0', offsetRatio: null },
    ]);
    expect(notesOf(doc)[0]!.syllable?.user).toBeUndefined();

    // 用户层叠加在编辑层之上
    doc = setUserBoundaryOffsets(doc, [{ carrierId: id, key: '0', offsetRatio: 0.05 }]);
    doc = applyAutomationDurations(doc, [{ carrierId: id, durations: [0.5, 0.3, 0.2], signature: sig }]);
    expect(notesOf(doc)[0]!.syllable?.automation).toEqual({ durations: [0.5, 0.3, 0.2], signature: sig });
    expect(notesOf(doc)[0]!.syllable?.user?.offsets).toEqual({ '0': 0.05 });
    nearEach(detailedOf(doc).payload.effective, [0.55, 0.25, 0.2]);

    // 宿主重算编辑层（不传签名自动现算）不覆盖用户层
    doc = applyAutomationDurations(doc, [{ carrierId: id, durations: [0.1, 0.1, 0.8] }]);
    expect(notesOf(doc)[0]!.syllable?.user?.offsets).toEqual({ '0': 0.05 });
    nearEach(detailedOf(doc).payload.effective, [0.15, 0.05, 0.8]);

    // 清除用户层只清 user，不动 automation
    const cleared = clearUserPhonemeOffsets(doc);
    expect(notesOf(cleared)[0]!.syllable?.user).toBeUndefined();
    expect(notesOf(cleared)[0]!.syllable?.automation?.durations).toEqual([0.1, 0.1, 0.8]);
    nearEach(detailedOf(cleared).payload.effective, [0.1, 0.1, 0.8]);
  });

  it('写编辑层整批原子校验，非法输入抛错且不产生部分写入', () => {
    const id = 'n1';
    let doc = syllableDoc(['a', 'b', 'c']);
    doc = applyAutomationDurations(doc, [{ carrierId: id, durations: [0.4, 0.3, 0.3] }]);
    const sig = phonemeUnitSignature(['a', 'b', 'c']);
    expect(() => applyAutomationDurations(doc, [{ carrierId: id, durations: [0.2, 0.3] }])).toThrow();
    expect(() => applyAutomationDurations(doc, [{ carrierId: id, durations: [0.2, 0.3, Number.NaN] }])).toThrow();
    expect(() => applyAutomationDurations(doc, [{ carrierId: id, durations: [-0.1, 0.3, 0.8] }])).toThrow();
    expect(() => applyAutomationDurations(doc, [{ carrierId: id, durations: [0, 0, 0] }])).toThrow();
    expect(() => applyAutomationDurations(doc, [
      { carrierId: id, durations: [0.2, 0.3, 0.5], signature: 'stale' },
    ])).toThrow();
    expect(() => applyAutomationDurations(doc, [{ carrierId: 'missing', durations: [0.2, 0.3, 0.5] }])).toThrow();
    expect(() => applyAutomationDurations(doc, [
      { carrierId: 'missing', durations: [0.2, 0.3, 0.5] },
      { carrierId: id, durations: [0.2, 0.3, 0.5], signature: sig },
    ])).toThrow();
    expect(() => applyAutomationDurations(doc, [
      { carrierId: id, durations: [0.2, 0.3, 0.5], signature: sig },
      { carrierId: id, durations: [0.2, 0.3, 0.5], signature: sig },
    ])).toThrow();
    // 单音符无音节 / 第二项非法：整体抛错，不落第一项
    expect(() => applyAutomationDurations(docWith([mk('plain', 0, 1, 'a')]), [
      { carrierId: 'plain', durations: [0.5] },
    ])).toThrow();
    const two = docWith([
      mk('n1', 0, 1, '啊', { syllable: { phonemes: ['a', 'b'], language: 'zh' } }),
      mk('n2', 1, 1, '哦', { syllable: { phonemes: ['c', 'd'], language: 'zh' } }),
    ]);
    expect(() => applyAutomationDurations(two, [
      { carrierId: 'n1', durations: [0.5, 0.5] },
      { carrierId: 'n2', durations: [0.5] },
    ])).toThrow();
  });

  it('写用户层拒绝非法键/非有限值与未知载体', () => {
    const doc = syllableDoc(['a', 'b', 'c']);
    expect(() => setUserBoundaryOffsets(doc, [{ carrierId: 'n1', key: '2', offsetRatio: 0.1 }])).toThrow();
    expect(() => setUserBoundaryOffsets(doc, [{ carrierId: 'n1', key: 'x', offsetRatio: 0.1 }])).toThrow();
    expect(() => setUserBoundaryOffsets(doc, [
      { carrierId: 'n1', key: '0', offsetRatio: Number.NaN },
    ])).toThrow();
    expect(() => setUserBoundaryOffsets(doc, [
      { carrierId: 'n1', key: '0', offsetRatio: Number.POSITIVE_INFINITY },
    ])).toThrow();
    expect(() => setUserBoundaryOffsets(doc, [{ carrierId: 'missing', key: '0', offsetRatio: 0.1 }])).toThrow();
    expect(() => setUserBoundaryOffsets(docWith([mk('n1', 0, 1, 'a')]), [
      { carrierId: 'n1', key: '0', offsetRatio: 0.1 },
    ])).toThrow();
    const written = setUserBoundaryOffsets(doc, [
      { carrierId: 'n1', key: '0', offsetRatio: 0.1 },
      { carrierId: 'n1', key: '1', offsetRatio: -0.05 },
    ]);
    expect(notesOf(written)[0]!.syllable?.user?.offsets).toEqual({ '0': 0.1, '1': -0.05 });
    // clear 可只清指定载体
    const both = docWith([
      mk('n1', 0, 1, '啊', { syllable: { phonemes: ['a', 'b'] } }),
      mk('n2', 1, 1, '哦', { syllable: { phonemes: ['c', 'd'] } }),
    ]);
    let seeded = setUserBoundaryOffsets(both, [
      { carrierId: 'n1', key: '0', offsetRatio: 0.1 },
      { carrierId: 'n2', key: '0', offsetRatio: 0.2 },
    ]);
    seeded = clearUserPhonemeOffsets(seeded, new Set(['n1']));
    expect(notesOf(seeded).find((note) => note.id === 'n1')!.syllable?.user).toBeUndefined();
    expect(notesOf(seeded).find((note) => note.id === 'n2')!.syllable?.user?.offsets).toEqual({ '0': 0.2 });
  });
});

describe('applySyllableUnits（结构化音节批量写入与校验）', () => {
  it('写入载体、label 原样写入不截断、支持拖音整组绑定', () => {
    const single = applySyllableUnits(
      docWith([mk('n1', 0, 1, '', { groupId: 'g1' })]),
      [{ noteIds: ['n1'], phonemes: ['zh/n', 'zh/i'], language: 'ZH', label: '你好' }],
    );
    const note = notesOf(single)[0]!;
    expect(note).toMatchObject({ lyric: '你好', pinyin: '' });
    expect(note.syllable).toEqual({ phonemes: ['zh/n', 'zh/i'], language: 'zh' });
    const singlePayload = payloadOf(single);
    expect(singlePayload.syllables[0]).toMatchObject({
      lyric: '你好', phonemes: ['zh/n', 'zh/i'], language: 'zh', unknown: false,
    });
    nearEach(singlePayload.effective, [0.2, 0.8]);

    // 拖音组：noteIds 顺序无关，音节只落组首载体，成员清空
    const drag = docWith([
      mk('m1', 0, 0.5, '你', { groupId: 'g3', pinyin: 'ni' }),
      mk('m2', 0.5, 0.5, '', { groupId: 'g3', syllable: { phonemes: ['stale'] } }),
    ]);
    const bound = applySyllableUnits(drag, [
      { noteIds: ['m2', 'm1'], phonemes: ['zh/n', 'zh/i'], language: 'zh', label: '你' },
    ]);
    const [m1, m2] = notesOf(bound);
    expect(m1).toMatchObject({ lyric: '你', pinyin: '', groupId: 'g3' });
    expect(m1!.syllable).toEqual({ phonemes: ['zh/n', 'zh/i'], language: 'zh' });
    expect(m2).toMatchObject({ lyric: '', pinyin: '' });
    expect(m2!.syllable).toBeUndefined();
    const dragPayload = payloadOf(bound);
    expect(dragPayload.members).toEqual([['m1', 'm2']]);
    nearEach(dragPayload.effective, [0.2, 0.8]);
  });

  it('拒绝空/非法输入、未知 id、跨组、部分组与重复单元', () => {
    const doc = docWith([
      mk('m1', 0, 0.5, '你', { groupId: 'g3' }),
      mk('m2', 0.5, 0.5, '', { groupId: 'g3' }),
      mk('n1', 1, 0.5, '好', { groupId: 'g4' }),
    ]);
    expect(() => applySyllableUnits(doc, [{ noteIds: [], phonemes: ['a'] }])).toThrow();
    expect(() => applySyllableUnits(doc, [{ noteIds: ['m1', 'm2'], phonemes: [] }])).toThrow();
    expect(() => applySyllableUnits(doc, [{ noteIds: ['m1', 'm2'], phonemes: ['a', '  '] }])).toThrow();
    expect(() => applySyllableUnits(doc, [{ noteIds: ['missing'], phonemes: ['a'] }])).toThrow();
    expect(() => applySyllableUnits(doc, [{ noteIds: ['m1', 'm1'], phonemes: ['a'] }])).toThrow();
    expect(() => applySyllableUnits(doc, [{ noteIds: ['m1'], phonemes: ['a'] }])).toThrow();
    expect(() => applySyllableUnits(doc, [{ noteIds: ['m1', 'm2', 'n1'], phonemes: ['a'] }])).toThrow();
    expect(() => applySyllableUnits(doc, [
      { noteIds: ['m1', 'm2'], phonemes: ['a'] },
      { noteIds: ['m1', 'm2'], phonemes: ['b'] },
    ])).toThrow();
    expect(() => applySyllableUnits(doc, [
      { noteIds: ['m1', 'm2'], phonemes: ['a'] },
      { noteIds: ['n1'], phonemes: ['b'] },
    ])).not.toThrow();
  });

  it('签名不变保留 automation/user，token 或显式语言变化时失效清理', () => {
    const sig = phonemeUnitSignature(['zh/n', 'zh/i'], 'zh');
    let doc = applySyllableUnits(docWith([mk('n1', 0, 1, '你')]), [
      { noteIds: ['n1'], phonemes: ['zh/n', 'zh/i'], language: 'zh', label: '你' },
    ]);
    doc = applyAutomationDurations(doc, [{ carrierId: 'n1', durations: [0.4, 0.6], signature: sig }]);
    doc = setUserBoundaryOffsets(doc, [{ carrierId: 'n1', key: '0', offsetRatio: 0.1 }]);

    const same = applySyllableUnits(doc, [
      { noteIds: ['n1'], phonemes: ['zh/n', 'zh/i'], language: 'zh' },
    ]);
    expect(notesOf(same)[0]!.syllable?.automation?.durations).toEqual([0.4, 0.6]);
    expect(notesOf(same)[0]!.syllable?.user?.offsets).toEqual({ '0': 0.1 });

    const tokenChanged = applySyllableUnits(doc, [
      { noteIds: ['n1'], phonemes: ['zh/m', 'zh/i'], language: 'zh' },
    ]);
    expect(notesOf(tokenChanged)[0]!.syllable).toEqual({ phonemes: ['zh/m', 'zh/i'], language: 'zh' });

    const languageChanged = applySyllableUnits(doc, [
      { noteIds: ['n1'], phonemes: ['zh/n', 'zh/i'], language: 'en' },
    ]);
    expect(notesOf(languageChanged)[0]!.syllable).toEqual({ phonemes: ['zh/n', 'zh/i'], language: 'en' });
  });

  it('首音素或显式语言变化时清理前一相邻单元的 next 偏移', () => {
    const seed = setUserBoundaryOffsets(docWith([
      mk('a', 0, 1, '甲', { groupId: 'ga', syllable: { phonemes: ['a', 'b'], language: 'zh' } }),
      mk('b', 1, 1, '乙', { groupId: 'gb', syllable: { phonemes: ['c', 'd'], language: 'zh' } }),
    ]), [
      { carrierId: 'a', key: NEXT_BOUNDARY_KEY, offsetRatio: 0.1 },
      { carrierId: 'a', key: '0', offsetRatio: 0.05 },
      { carrierId: 'b', key: '0', offsetRatio: 0.02 },
    ]);

    const firstChanged = applySyllableUnits(seed, [
      { noteIds: ['b'], phonemes: ['e', 'd'], language: 'zh' },
    ]);
    expect(notesOf(firstChanged).find((note) => note.id === 'a')!.syllable?.user?.offsets)
      .toEqual({ '0': 0.05 });
    expect(notesOf(firstChanged).find((note) => note.id === 'b')!.syllable?.user).toBeUndefined();

    // 仅第二音素变化：入口边界未变，保留前一单元 next，只清本单元失效用户项
    const secondChanged = applySyllableUnits(seed, [
      { noteIds: ['b'], phonemes: ['c', 'e'], language: 'zh' },
    ]);
    expect(notesOf(secondChanged).find((note) => note.id === 'a')!.syllable?.user?.offsets)
      .toEqual({ [NEXT_BOUNDARY_KEY]: 0.1, '0': 0.05 });
    expect(notesOf(secondChanged).find((note) => note.id === 'b')!.syllable?.user).toBeUndefined();
  });
});

describe('merge / split 后的载体与预算', () => {
  it('merge 把发音信息归并到组首载体并清空其他成员', () => {
    const doc = docWith([
      mk('a', 0, 0.5, '', { groupId: 'ga' }),
      mk('b', 0.5, 0.5, '好', { groupId: 'gb', syllable: { phonemes: ['h', 'ao'], language: 'zh' } }),
    ]);
    const merged = mergeSelection(doc, new Set(['a', 'b']));
    const [a, b] = notesOf(merged);
    expect(a).toMatchObject({ id: 'a', groupId: 'ga', lyric: '好', pinyin: '' });
    expect(a!.syllable).toEqual({ phonemes: ['h', 'ao'], language: 'zh' });
    expect(b).toMatchObject({ id: 'b', groupId: 'ga', lyric: '', pinyin: '' });
    expect(b!.syllable).toBeUndefined();
    const payload = payloadOf(merged);
    expect(payload.members).toEqual([['a', 'b']]);
    expect(payload.syllables[0]).toMatchObject({ lyric: '好', phonemes: ['h', 'ao'] });
    nearEach(payload.effective, [0.2, 0.8]);
  });

  it('split 保留旧组首的 syllable，预算变化按比例缩放编辑层且用户层比例不变', () => {
    const sig = phonemeUnitSignature(['a', 'b'], 'zh');
    let doc = docWith([
      mk('a', 0, 0.5, '好', { groupId: 'g', syllable: { phonemes: ['a', 'b'], language: 'zh' } }),
      mk('b', 0.5, 0.5, '', { groupId: 'g' }),
    ]);
    doc = applyAutomationDurations(doc, [{ carrierId: 'a', durations: [0.4, 0.6], signature: sig }]);
    doc = setUserBoundaryOffsets(doc, [{ carrierId: 'a', key: '0', offsetRatio: 0.1 }]);

    const split = splitSelection(doc, new Set(['a', 'b']));
    const [sa, sb] = notesOf(split);
    expect(sa!.groupId).not.toBe('g');
    expect(sb!.groupId).not.toBe('g');
    expect(sa!.groupId).not.toBe(sb!.groupId);
    expect(sa).toMatchObject({ lyric: '好' });
    nearEach(sa!.syllable!.automation!.durations, [0.2, 0.3]);
    expect(sa!.syllable?.user?.offsets).toEqual({ '0': 0.1 });
    expect(sb!.syllable).toBeUndefined();
    expect(sb).toMatchObject({ lyric: '', pinyin: '' });
    const splitEffective = payloadOf(split).effective;
    nearEach(splitEffective.slice(0, 2), [0.25, 0.25]);
    expectValidDurations(splitEffective, 1);

    const remerged = mergeSelection(split, new Set(['a', 'b']));
    const [ra, rb] = notesOf(remerged);
    expect(ra!.groupId).toBe(sa!.groupId);
    expect(rb!.groupId).toBe(sa!.groupId);
    nearEach(ra!.syllable!.automation!.durations, [0.4, 0.6]);
    expect(ra!.syllable?.user?.offsets).toEqual({ '0': 0.1 });
  });
});

describe('缩放与守恒（tempo / 音符 / 拖音组成员）', () => {
  it('改 tempo 后编辑层按比例缩放、边界同比例缩放、用户层比例不变', () => {
    const sig = phonemeUnitSignature(['a', 'b', 'c'], 'zh');
    let doc = docWith([mk('n1', 0, 2, '啊', { syllable: { phonemes: ['a', 'b', 'c'], language: 'zh' } })]);
    doc = applyAutomationDurations(doc, [{ carrierId: 'n1', durations: [0.4, 0.8, 0.8], signature: sig }]);
    doc = setUserBoundaryOffsets(doc, [{ carrierId: 'n1', key: '0', offsetRatio: 0.05 }]);
    const before = detailedOf(doc).payload;
    nearEach(before.effective, [0.5, 0.7, 0.8]);

    const faster = setTempo(doc, 240);
    nearEach(notesOf(faster)[0]!.syllable!.automation!.durations, [0.2, 0.4, 0.4]);
    expect(notesOf(faster)[0]!.syllable?.user?.offsets).toEqual({ '0': 0.05 });
    const after = detailedOf(faster).payload;
    nearEach(after.effective, [0.25, 0.35, 0.4]);
    after.effective.forEach((value, index) => near(value, before.effective[index]! * 0.5));
    expectValidDurations(after.effective, 1);
    const beforeBoundaries = detailedOf(doc).plan.boundaries;
    const afterBoundaries = detailedOf(faster).plan.boundaries;
    afterBoundaries.forEach((boundary, index) => {
      near(boundary.positionSec, beforeBoundaries[index]!.positionSec * 0.5);
    });
    expect(setTempo(doc, 120)).toBe(doc);
  });

  it('resizeNote 等比缩放单音符编辑层，词内转移随音符时长缩放且段和守恒', () => {
    const sig = phonemeUnitSignature(['a', 'b', 'c'], 'zh');
    let doc = docWith([mk('n1', 0, 1, '啊', { syllable: { phonemes: ['a', 'b', 'c'], language: 'zh' } })]);
    doc = applyAutomationDurations(doc, [{ carrierId: 'n1', durations: [0.3, 0.3, 0.4], signature: sig }]);
    doc = setUserBoundaryOffsets(doc, [{ carrierId: 'n1', key: '1', offsetRatio: 0.1 }]);

    const longer = resizeNote(doc, 'n1', 2 * TICKS_PER_SEC);
    nearEach(notesOf(longer)[0]!.syllable!.automation!.durations, [0.6, 0.6, 0.8]);
    expect(notesOf(longer)[0]!.syllable?.user?.offsets).toEqual({ '1': 0.1 });
    const longPayload = detailedOf(longer).payload;
    nearEach(longPayload.effective, [0.6, 0.8, 0.6]);
    expectValidDurations(longPayload.effective, 2);

    const shorter = resizeNote(doc, 'n1', 0.5 * TICKS_PER_SEC);
    nearEach(notesOf(shorter)[0]!.syllable!.automation!.durations, [0.15, 0.15, 0.2]);
    expect(notesOf(shorter)[0]!.syllable?.user?.offsets).toEqual({ '1': 0.1 });
    const shortPayload = detailedOf(shorter).payload;
    nearEach(shortPayload.effective, [0.15, 0.2, 0.15]);
    expectValidDurations(shortPayload.effective, 0.5);
  });

  it('拖音组成员改长（resize / patchNotes / mapNotes）按组总秒缩放并保持段和', () => {
    const sig = phonemeUnitSignature(['a', 'b'], 'zh');
    let doc = docWith([
      mk('m1', 0, 1, '啊', { groupId: 'g', syllable: { phonemes: ['a', 'b'], language: 'zh' } }),
      mk('m2', 1, 1, '', { groupId: 'g' }),
    ]);
    doc = applyAutomationDurations(doc, [{ carrierId: 'm1', durations: [0.8, 1.2], signature: sig }]);
    const basePayload = payloadOf(doc);
    nearEach(basePayload.effective, [0.8, 1.2]);
    expectValidDurations(basePayload.effective, 2);

    const resized = resizeNote(doc, 'm2', 3 * TICKS_PER_SEC);
    nearEach(notesOf(resized)[0]!.syllable!.automation!.durations, [1.2, 1.8]);
    const resizedPayload = payloadOf(resized);
    nearEach(resizedPayload.effective, [1.2, 1.8]);
    expectValidDurations(resizedPayload.effective, 3);

    const patched = patchNotes(resized, new Set(['m2']), { length: 1.5 * TICKS_PER_SEC });
    nearEach(notesOf(patched)[0]!.syllable!.automation!.durations, [1.0, 1.5]);
    const patchedPayload = payloadOf(patched);
    nearEach(patchedPayload.effective, [1.0, 1.5]);
    expectValidDurations(patchedPayload.effective, 2.5);

    const mapped = mapNotes(patched, new Set(['m2']), (note) => ({
      ...note,
      length: note.length + TICKS_PER_SEC,
    }));
    nearEach(notesOf(mapped)[0]!.syllable!.automation!.durations, [1.4, 2.1]);
    const mappedPayload = payloadOf(mapped);
    nearEach(mappedPayload.effective, [1.4, 2.1]);
    expectValidDurations(mappedPayload.effective, 3.5);
  });

  it('脏文档中存储预算与当前音符不一致时按当前时值归一并守恒', () => {
    const sig = phonemeUnitSignature(['a', 'b'], 'zh');
    const doc = docWith([
      mk('n1', 0, 1, '啊', {
        syllable: {
          phonemes: ['a', 'b'],
          language: 'zh',
          automation: { durations: [2, 3], signature: sig },
        },
      }),
    ]);
    const payload = payloadOf(doc);
    nearEach(payload.effective, [0.4, 0.6]);
    expectValidDurations(payload.effective, 1);
  });
});

describe('歌词/拼音修改清空旧音节（纯 doc-op）', () => {
  it('setLyric / setPinyin 清空整组旧 syllable 并保留多字符文本', () => {
    const doc = docWith([
      mk('a', 0, 0.5, '你', { groupId: 'g', pinyin: 'ni', syllable: { phonemes: ['zh/n', 'zh/i'], language: 'zh' } }),
      mk('b', 0.5, 0.5, '', { groupId: 'g', syllable: { phonemes: ['stale'] } }),
    ]);
    const lyricNext = setLyric(doc, 'a', ' 你好呀 ');
    expect(notesOf(lyricNext).every((note) => note.syllable === undefined)).toBe(true);
    expect(notesOf(lyricNext)[0]).toMatchObject({ lyric: '你好呀', pinyin: '' });

    const pinyinNext = setPinyin(doc, 'a', ' HAO ');
    expect(notesOf(pinyinNext).every((note) => note.syllable === undefined)).toBe(true);
    expect(notesOf(pinyinNext)[0]).toMatchObject({ lyric: '你', pinyin: 'hao' });
  });
});

/** 保留旧测试的 PADDING_BASE 断言：段载荷边距字段仍来自 segment。 */
describe('边距字段保持段级来源', () => {
  it('显式音节段仍携带 headPadSeconds / tailPadSeconds', () => {
    const doc = docWith([
      mk('n1', 0, 1, '先', { syllable: { phonemes: ['zh/x', 'zh/ian'], language: 'zh' } }),
      mk('n2', 1, 1, '你', { syllable: { phonemes: ['zh/n', 'zh/i'], language: 'zh' } }),
    ]);
    const { payload } = detailedOf(doc);
    near(payload.headPadSeconds, PADDING_BASE);
    near(payload.tailPadSeconds, PADDING_BASE);
    const groups = groupViews(segmentOf(doc), payload.syllables, payload.members);
    near(payload.effective.reduce((a, b) => a + b, 0), 2);
    expect(phonemeBlocks(groups, payload.effective).map((block) => block.token)).toEqual([
      'zh/x', 'zh/ian', 'zh/n', 'zh/i',
    ]);
  });
});

// 保持 resolver fixture 的覆盖：旧 API 测试移除后仍验证 fallback 解析整体链路。
describe('resolver 回退链路', () => {
  it('无显式音节时按拼音/歌词解析并标记未知项', () => {
    const doc = docWith([mk('n1', 0, 1, '先'), mk('n2', 1, 1, '囧')]);
    const payload = payloadOf(doc, resolver, { language: 'zh' });
    expect(payload.syllables[0]).toMatchObject({ phonemes: ['x', 'ian'], unknown: false });
    expect(payload.syllables[1]).toMatchObject({ phonemes: ['SP'], unknown: true });
    expect(payload.unknown).toEqual(['囧']);
  });
});
