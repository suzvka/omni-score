import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Line } from 'react-konva';
import { ScoreEditor, createAudioAsset, registerAudioAsset, useEditorTheme } from '../src/react/index';
import type { EditorBackend, CurvePreset, PianoOverlayContext, PianoOverlaySpec } from '../src/react/index';
import type { StudioDoc, StudioNote } from '../src/core/types';

const DICT: Record<string, string[]> = {
  春: ['ch', 'un'], 眠: ['m', 'ian'], 不: ['b', 'u'], 觉: ['j', 've'], 晓: ['x', 'iao'],
  处: ['ch', 'u'], 闻: ['w', 'en'], 啼: ['t', 'i'], 鸟: ['n', 'iao'], 夜: ['y', 'e'],
  来: ['l', 'ai'], 风: ['f', 'eng'], 雨: ['y', 'u'], 声: ['sh', 'eng'], 花: ['h', 'ua'],
  落: ['l', 'uo'], 知: ['zh', 'i'], 道: ['d', 'ao'], 多: ['d', 'uo'], 少: ['sh', 'ao'],
  江: ['j', 'iang'], 碧: ['b', 'i'], 逾: ['y', 'u'], 白: ['b', 'ai'], 山: ['sh', 'an'],
  青: ['q', 'ing'], 欲: ['y', 'u'], 燃: ['r', 'an'], 今: ['j', 'in'], 又: ['y', 'ou'],
  何: ['h', 'e'], 日: ['r', 'i'], 是: ['sh', 'i'], 归: ['g', 'ui'], 年: ['n', 'ian'],
};

const backend: EditorBackend = {
  resolveSyllable(lyric, pinyin) {
    const key = lyric.trim();
    if (!key || key === '?' || key === '？') {
      return { pinyin: pinyin || lyric, tokens: [pinyin || 'unk'], unknown: true };
    }
    const tokens = DICT[key] ?? ['z', 'a'];
    return { pinyin: pinyin || key, tokens, unknown: false };
  },
  pinyinCandidates(lyric) {
    if (lyric === '觉') return ['jiao', 'jue'];
    if (lyric === '乐') return ['le', 'yue'];
    return [];
  },
  async prepareVoice(_voiceId, _language, report) {
    report({ busy: true, text: '准备声库词典…' });
    await new Promise((r) => setTimeout(r, 300));
    report({ busy: false, ready: true, entries: 4120 });
  },
  canRender: () => true,
  validateConfig: () => null,
  async renderSegment({ segment, onEvent }) {
    onEvent({ stage: 'preprocess', percent: 30 });
    await new Promise((r) => setTimeout(r, 80));
    onEvent({ stage: 'synth', percent: 70 });
    const sr = 24000;
    const durSec = Math.max(0.1, segment.endSec - segment.startSec);
    const samples = new Float32Array(Math.round(durSec * sr));
    for (const n of segment.notes) {
      if (n.rest || n.midi <= 0) continue;
      const freq = 440 * Math.pow(2, (n.midi - 69) / 12);
      const s0 = Math.max(0, Math.round((n.startSec - segment.startSec) * sr));
      const s1 = Math.min(samples.length, Math.round((n.startSec - segment.startSec + n.durSec) * sr));
      for (let i = s0; i < s1; i++) {
        const t = (i - s0) / sr;
        const env = Math.min(1, t / 0.02) * Math.min(1, (s1 - i) / sr / 0.04);
        samples[i] += 0.12 * env * Math.sin(2 * Math.PI * freq * t);
      }
    }
    onEvent({ stage: 'done', percent: 100 });
    return { samples, sampleRate: sr, log: `mock 渲染完成（${segment.notes.length} 音符）` };
  },
  async predictDurations({ segment }) {
    const total = segment.notes.reduce((acc, n) => acc + (n.syllable?.phonemes.length ?? (n.rest ? 1 : 2)), 0);
    return Array.from({ length: total }, () => segment.endSec - segment.startSec > 0 ? (segment.endSec - segment.startSec) / Math.max(1, total) : 0.05);
  },
};

function makeNotes(): StudioNote[] {
  const P = 480;
  const line1 = [
    { lyric: '春', midi: 64, len: 1.5 }, { lyric: '眠', midi: 66, len: 1.5 },
    { lyric: '不', midi: 68, len: 1 }, { lyric: '觉', midi: 69, len: 2 },
    { lyric: '晓', midi: 71, len: 2.5 },
  ];
  const line2 = [
    { lyric: '处', midi: 69, len: 1.5 }, { lyric: '处', midi: 68, len: 1.5 },
    { lyric: '闻', midi: 66, len: 2 }, { lyric: '啼', midi: 64, len: 1.5 },
    { lyric: '鸟', midi: 64, len: 2 },
  ];
  const line3 = [
    { lyric: '夜', midi: 62, len: 1.5 }, { lyric: '来', midi: 64, len: 1.5 },
    { lyric: '风', midi: 66, len: 2 }, { lyric: '雨', midi: 69, len: 2 },
    { lyric: '声', midi: 71, len: 2 },
  ];
  const line4 = [
    { lyric: '花', midi: 69, len: 2 }, { lyric: '落', midi: 68, len: 2 },
    { lyric: '知', midi: 66, len: 2 }, { lyric: '多', midi: 64, len: 1.5 },
    { lyric: '少', midi: 61, len: 3.5 },
  ];
  const phrases = [line1, line2, line3, line4, line1, line2, line3, line4];
  const notes: StudioNote[] = [];
  let seq = 0;
  let tick = P * 4; // 1 小节空拍进入
  for (let p = 0; p < phrases.length; p++) {
    let local = 0;
    const phrase = phrases[p];
    for (let i = 0; i < phrase.length; i++) {
      const item = phrase[i];
      const len = Math.round(item.len * P);
      const gid = `g_${seq}`;
      notes.push({
        id: `n_${seq++}`,
        start: tick + Math.round(local * P),
        length: len,
        midi: item.midi,
        lyric: item.lyric,
        pinyin: '',
        groupId: gid,
        // 部分字做 2 音节显式 phoneme 以便测试多音素块
        ...(i === phrase.length - 1 && p % 2 === 0
          ? { syllable: { phonemes: DICT[item.lyric] ?? ['x', 'u'] } }
          : {}),
      });
      local += item.len + (i === 2 ? 0.5 : 0); // 中间留一个小休止
    }
    tick += Math.round(local * P) + P * 1.5; // 乐句间气口
  }
  // 一个重叠音符，验证重叠灰显与样式
  notes.push({
    id: `n_overlap`,
    start: notes[3]!.start + 120,
    length: 300,
    midi: 76,
    lyric: '叠',
    pinyin: '',
    groupId: 'g_overlap',
  });
  return notes.sort((a, b) => a.start - b.start);
}

const STEP_TICK = 30; // 每拍 16 点

function makePitchSeries(mainNotes: StudioNote[], count: number): number[] {
  const pitch: number[] = [];
  for (let i = 0; i < count; i++) {
    const tick = i * STEP_TICK;
    const beatPos = tick / 480;
    const covering = mainNotes.find((n) => !n.rest && tick >= n.start && tick < n.start + n.length);
    const prev = [...mainNotes].reverse().find((n) => !n.rest && n.start <= tick);
    const baseMidi = covering?.midi ?? prev?.midi ?? 64;
    pitch.push(Math.round((baseMidi + Math.sin(beatPos * 7.5) * 0.32) * 100) / 100);
  }
  return pitch;
}

function buildDoc(): StudioDoc {
  const stepTick = STEP_TICK;
  const count = 16 * 80;
  const mainNotes = makeNotes();
  const energy: number[] = [];
  for (let i = 0; i < count; i++) {
    const tick = i * stepTick;
    const beatPos = tick / 480;
    energy.push(0.5 + 0.28 * Math.sin(beatPos * 0.85) + 0.12 * Math.cos(beatPos * 3.1));
  }
  return {
    version: 2,
    name: '春晓 · 视觉验收工程',
    tempo: 108,
    ticksPerBeat: 480,
    tracks: [
      {
        id: 'vt_main',
        kind: 'vocal',
        name: '主唱',
        language: 'zh',
        notes: mainNotes,
        curves: {
          stepTick,
          curves: [{ id: 'energy', values: energy }],
        },
      },
      {
        id: 'vt_harmony',
        kind: 'vocal',
        name: '和声轨',
        language: 'zh',
        notes: mainNotes.filter((_, i) => i % 2 === 0 && i < 48).map((n, i) => ({
          ...n,
          id: `h_${i}`,
          midi: n.midi - 4,
          groupId: `hg_${i}`,
          syllable: undefined,
        })),
        curves: { stepTick, curves: [] },
      },
      {
        id: 'at_accomp',
        kind: 'audio',
        name: '钢琴伴奏',
        clips: [
          { id: 'clip_1', assetId: 'asset_piano', name: '钢琴分解和弦 A', startTick: 0, offsetSec: 0, durationSec: 16 },
          { id: 'clip_2', assetId: 'asset_piano', name: '钢琴分解和弦 B', startTick: 480 * 33, offsetSec: 4, durationSec: 18 },
        ],
      },
    ],
  };
}

function registerMockAudio() {
  const sr = 24000;
  const samples = new Float32Array(sr * 40);
  const chords = [
    [261.63, 329.63, 392.0, 493.88],
    [220.0, 261.63, 329.63, 392.0],
    [293.66, 349.23, 440.0, 523.25],
    [196.0, 246.94, 293.66, 392.0],
  ];
  for (let i = 0; i < samples.length; i++) {
    const t = i / sr;
    const chord = chords[Math.floor(t / 2.5) % chords.length]!;
    let v = 0;
    for (let c = 0; c < chord.length; c++) {
      const local = (t + c * 0.15) % 1.25;
      v += Math.exp(-local * 3.5) * 0.08 * Math.sin(2 * Math.PI * chord[c] * t);
    }
    samples[i] = v;
  }
  registerAudioAsset(createAudioAsset({ id: 'asset_piano', name: 'piano.wav', samples, sampleRate: sr }));
}
registerMockAudio();

const CURVE_PRESETS: CurvePreset[] = [
  { id: 'energy', label: '能量', min: 0, max: 1, value: 0.5, color: '#90cd92' },
  { id: 'breathiness', label: '气声', min: 0, max: 1, value: 0.25, color: '#dea4e0' },
];

function PitchOverlayLine({ ctx, values }: { ctx: PianoOverlayContext; values: number[] }) {
  const { tokens } = useEditorTheme();
  const stepTick = ctx.studio.curves.stepTick > 0 ? ctx.studio.curves.stepTick : STEP_TICK;
  const maxPoints = 1200;
  const fromIdx = Math.max(0, Math.floor(ctx.viewportTicks.from / stepTick) - 1);
  const toIdx = Math.min(values.length - 1, Math.ceil(ctx.viewportTicks.to / stepTick) + 1);
  if (toIdx < fromIdx || values.length === 0) return null;
  const stride = Math.max(1, Math.ceil((toIdx - fromIdx + 1) / maxPoints));
  const indices: number[] = [];
  for (let i = fromIdx; i <= toIdx; i += stride) indices.push(i);
  if (indices[indices.length - 1] !== toIdx) indices.push(toIdx);
  const points: number[] = [];
  for (const i of indices) {
    const v = values[i]!;
    if (!Number.isFinite(v)) continue;
    points.push(ctx.xOf(i * stepTick), ctx.yOf(v) + ctx.rowHeight / 2);
  }
  if (points.length < 4) return null;
  return (
    <>
      <Line points={points} stroke={tokens.canvas} strokeWidth={4} opacity={0.5} lineCap="round" lineJoin="round" listening={false} />
      <Line points={points} stroke={tokens.curveEdited} strokeWidth={1.6} opacity={0.92} lineCap="round" lineJoin="round" listening={false} />
    </>
  );
}

function HostSettings() {
  const [voice, setVoice] = useState('yungui_lite');
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
        <span>声库</span>
        <select className="os-select" value={voice} onChange={(e) => setVoice(e.target.value)} style={{ flex: 1 }}>
          <option value="yungui_lite">云归 · 清亮女声</option>
          <option value="suzv">宿醉 · 少年音</option>
        </select>
      </label>
      <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
        <span>唱法</span>
        <select className="os-select" defaultValue="pop" style={{ flex: 1 }}>
          <option value="pop">流行</option>
          <option value="soft">气声</option>
        </select>
      </label>
      <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
        <span>推理步数</span>
        <input className="os-input" type="number" defaultValue={28} min={1} max={100} style={{ width: 64 }} />
      </label>
    </div>
  );
}

function App() {
  const params = new URLSearchParams(window.location.search);
  const [theme, setTheme] = useState<'dark' | 'light'>(params.get('theme') === 'light' ? 'light' : 'dark');
  const [showCurveLane, setShowCurveLane] = useState(true);
  const [clean, setClean] = useState(params.get('clean') === '1');
  const pitchSeries = useMemo(() => makePitchSeries(makeNotes(), 16 * 80), []);
  const doc = useMemo(() => buildDoc(), []);
  const pianoOverlays = useMemo<PianoOverlaySpec[]>(() => [{
    id: 'playground-pitch',
    slot: 'under-notes',
    render: (ctx) => <PitchOverlayLine ctx={ctx} values={pitchSeries} />,
  }], [pitchSeries]);

  if (clean) document.body.classList.add('pg-clean');
  else document.body.classList.remove('pg-clean');

  return (
    <>
      <div className="pg-bar">
        <strong>omni-score playground</strong>
        <button data-active={theme === 'dark'} onClick={() => setTheme('dark')}>深色主题</button>
        <button data-active={theme === 'light'} onClick={() => setTheme('light')}>浅色主题</button>
        <button data-active={showCurveLane} onClick={() => setShowCurveLane((v) => !v)}>曲线面板</button>
        <button onClick={() => setClean((c) => !c)}>隐藏顶栏(纯净截图)</button>
      </div>
      <div className="pg-host">
        <ScoreEditor
          backend={backend}
          initialDoc={doc}
          voiceId="yungui_lite"
          language="zh"
          renderConfig={{ voice: 'demo' }}
          theme={theme}
          curvePresets={CURVE_PRESETS}
          pianoOverlays={pianoOverlays}
          showCurveLane={showCurveLane}
          renderSettingsSlot={<HostSettings />}
          style={{ flex: 1, height: '100%' }}
        />
      </div>
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
