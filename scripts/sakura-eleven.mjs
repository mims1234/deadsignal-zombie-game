// The Sakura District's voices and score, made with the ElevenLabs API directly (the user's subscription). Node 22+:
//
//   node --experimental-strip-types scripts/sakura-eleven.mjs models              the voice models this key can use
//   node --experimental-strip-types scripts/sakura-eleven.mjs find                Voice Library candidates per speaker
//   node --experimental-strip-types scripts/sakura-eleven.mjs audition            one line per candidate + a page to pick
//   node --experimental-strip-types scripts/sakura-eleven.mjs voices [ids...]     every line in src/sakura/lines.ts
//   node --experimental-strip-types scripts/sakura-eleven.mjs music [ids...]      every cue, at its exact length
//
// The key: ELEVENLABS_API_KEY from the environment or the repo's .env (never printed). The cast (speaker -> voice id)
// lives in research_notes/sakura-revoice/cast.json once picked. Takes are checked with ElevenLabs Scribe: the transcript
// must match the words and must not contain the [direction] tags; the closest take wins. MODEL picks the TTS model
// (default: the best v4 the key lists).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CUES, LINES } from '../src/sakura/lines.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const NOTES = join(ROOT, 'research_notes/sakura-revoice');
const TMP = join(tmpdir(), 'sakura-eleven');
mkdirSync(TMP, { recursive: true });
mkdirSync(NOTES, { recursive: true });

function key() {
  if (process.env.ELEVENLABS_API_KEY) return process.env.ELEVENLABS_API_KEY.trim();
  const f = join(ROOT, '.env');
  const m = existsSync(f) && readFileSync(f, 'utf8').match(/^ELEVENLABS_API_KEY\s*=\s*"?([^"\r\n]+)"?/m);
  if (m) return m[1].trim();
  throw new Error('No ElevenLabs key: add ELEVENLABS_API_KEY=... to .env');
}
const API = 'https://api.elevenlabs.io';
const K = key();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function el(path, { method = 'GET', json, form, raw = false } = {}) {
  for (let i = 0; ; i++) {
    const headers = { 'xi-api-key': K };
    if (json) headers['Content-Type'] = 'application/json';
    const r = await fetch(API + path, { method, headers, body: json ? JSON.stringify(json) : form });
    if (r.ok) return raw ? Buffer.from(await r.arrayBuffer()) : r.json();
    const t = (await r.text()).slice(0, 300);
    if ((r.status === 429 || r.status >= 500) && i < 4) {
      await sleep(3000 * (i + 1));
      continue;
    }
    const e = new Error(`${method} ${path.split('?')[0]}: ${r.status} ${t}`);
    e.status = r.status;
    e.body = t;
    throw e;
  }
}
async function pool(items, n, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}
const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const dur = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());
const readJson = (f, d) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : d);

// ---------------------------------------------------------------------------------------------
// models
// ---------------------------------------------------------------------------------------------

async function ttsModels() {
  return (await el('/v1/models')).filter((m) => m.can_do_text_to_speech);
}
async function pickModel() {
  if (process.env.MODEL) return process.env.MODEL;
  const ids = (await ttsModels()).map((m) => m.model_id);
  // full v4 first (not turbo/flash), then v3
  const order = [(i) => /v4/.test(i) && !/turbo|flash/.test(i), (i) => /v3/.test(i) && !/turbo|flash/.test(i)];
  for (const f of order) { const hit = ids.find(f); if (hit) return hit; }
  throw new Error(`no v4/v3 model on this key: ${ids.join(', ')}`);
}

// ---------------------------------------------------------------------------------------------
// casting
// ---------------------------------------------------------------------------------------------

// What each speaker sounds like, as Voice Library searches (the first that fills three slots wins, then the rest).
const WANT = {
  AOI: [{ gender: 'female', age: 'young', accent: 'japanese', search: 'soft' }, { gender: 'female', age: 'young', language: 'ja' }, { gender: 'female', age: 'young', search: 'gentle soft' }],
  HANA: [{ gender: 'female', search: 'calm confident' }, { gender: 'female', age: 'middle_aged', search: 'warm' }],
  YUZU: [{ gender: 'female', age: 'young', search: 'playful' }, { gender: 'female', age: 'young', search: 'energetic' }],
  COMMAND: [{ gender: 'male', age: 'middle_aged', search: 'military' }, { gender: 'male', age: 'middle_aged', search: 'authoritative' }],
  PILOT: [{ gender: 'male', search: 'intense' }, { gender: 'male', age: 'young', search: 'confident' }],
  PA: [{ gender: 'female', language: 'ja', search: 'announcer' }, { language: 'ja', search: 'calm' }, { gender: 'female', accent: 'japanese' }],
  SAYO: [{ gender: 'female', search: 'theatrical' }, { gender: 'female', search: 'dramatic villain' }, { gender: 'female', search: 'seductive' }],
  MEI: [{ gender: 'female', age: 'young', accent: 'japanese', search: 'sweet' }, { gender: 'female', age: 'young', search: 'sweet cute' }],
  MASK: [{ gender: 'female', search: 'whisper' }, { gender: 'female', search: 'asmr' }],
};

async function find() {
  const used = new Set();
  const out = {};
  for (const [who, qs] of Object.entries(WANT)) {
    const got = [];
    for (const q of qs) {
      if (got.length >= 3) break;
      const p = new URLSearchParams({ page_size: '20', sort: 'usage_character_count_1y', ...q });
      let res;
      try { res = await el(`/v1/shared-voices?${p}`); } catch (e) { console.log(`  ${who} ${p}: ${e.message}`); continue; }
      for (const v of res.voices ?? []) {
        if (got.length >= 3 || used.has(v.voice_id)) continue;
        used.add(v.voice_id);
        got.push({ voice_id: v.voice_id, owner: v.public_owner_id, name: v.name, accent: v.accent, age: v.age, gender: v.gender, language: v.language, description: (v.description || '').slice(0, 160), preview: v.preview_url });
      }
    }
    out[who] = got;
    console.log(`${who}: ${got.map((g) => g.name).join(' | ') || 'NONE'}`);
  }
  writeFileSync(join(NOTES, 'candidates.json'), JSON.stringify(out, null, 2));
}

/** Library voices must be in "My voices" before TTS; adds it once and remembers it. */
async function ensureVoice(c) {
  const added = readJson(join(NOTES, 'added.json'), {});
  if (added[c.voice_id]) return added[c.voice_id];
  const r = await el(`/v1/voices/add/${c.owner}/${c.voice_id}`, { method: 'POST', json: { new_name: `Sakura ${c.name}`.slice(0, 40) } });
  added[c.voice_id] = r.voice_id;
  writeFileSync(join(NOTES, 'added.json'), JSON.stringify(added, null, 2));
  return r.voice_id;
}

async function tts(voiceId, text, model) {
  const body = { text, model_id: model };
  return el(`/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, { method: 'POST', json: body, raw: true });
}

// ---------------------------------------------------------------------------------------------
// checking takes
// ---------------------------------------------------------------------------------------------

const words = (s) => s.toLowerCase().replace(/\[[^\]]*\]/g, ' ').normalize('NFKC').replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
function similarity(a, b) {
  // Japanese has no spaces: compare characters then
  const ja = /[぀-ヿ一-鿿]/.test(a);
  const x = ja ? [...a.replace(/\s|[、。]/g, '')] : words(a);
  const y = ja ? [...b.replace(/\s|[、。]/g, '')] : words(b);
  const d = Array.from({ length: x.length + 1 }, (_, i) => [i, ...Array(y.length).fill(0)]);
  for (let j = 1; j <= y.length; j++) d[0][j] = j;
  for (let i = 1; i <= x.length; i++) for (let j = 1; j <= y.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (x[i - 1] === y[j - 1] ? 0 : 1));
  return 1 - d[x.length][y.length] / Math.max(1, x.length, y.length);
}
async function check(line, file) {
  const fd = new FormData();
  fd.append('model_id', 'scribe_v1');
  fd.append('file', new Blob([readFileSync(file)]), 'take.mp3');
  let t = '';
  try { t = (await el('/v1/speech-to-text', { method: 'POST', form: fd })).text ?? ''; } catch (e) { return { score: 0.5, note: `scribe ${e.status}` }; }
  const want = line.say.replace(/^\[[^\]]*\]\s*/, '');
  const tag = (line.say.match(/^\[([^\]]*)\]/)?.[1] ?? '').toLowerCase();
  const tagWords = words(tag).filter((w) => w.length > 4);
  const spoke = tagWords.length > 0 && tagWords.filter((w) => words(t).includes(w) && !words(want).includes(w)).length >= Math.min(2, tagWords.length);
  const sim = similarity(want, t);
  return { score: sim - (spoke ? 1 : 0), note: `${(sim * 100).toFixed(0)}%${spoke ? ' TAGS' : ''} "${t.slice(0, 60)}"` };
}

function level(src, out) {
  ff(['-i', src, '-af', 'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.05,areverse,silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.15,areverse,loudnorm=I=-17:TP=-1.5:LRA=11', '-ac', '1', '-ar', '44100', '-b:a', '64k', out]);
}

// ---------------------------------------------------------------------------------------------
// audition
// ---------------------------------------------------------------------------------------------

function sampleLine(who) {
  const mine = LINES.filter((l) => l.who === who && !l.id.endsWith('_ja'));
  return [...mine].sort((a, b) => Math.abs(a.text.length - 150) - Math.abs(b.text.length - 150))[0] ?? LINES.find((l) => l.who === who);
}

async function audition() {
  const cands = readJson(join(NOTES, 'candidates.json'), null);
  if (!cands) throw new Error('run find first');
  const model = await pickModel();
  const dir = join(NOTES, 'audition');
  mkdirSync(dir, { recursive: true });
  const jobs = Object.entries(cands).flatMap(([who, list]) => list.map((c, i) => ({ who, c, i })));
  await pool(jobs, 3, async ({ who, c, i }) => {
    const line = sampleLine(who);
    try {
      const id = await ensureVoice(c);
      const raw = join(TMP, `aud_${who}_${i}.mp3`);
      writeFileSync(raw, await tts(id, line.say, model));
      level(raw, join(dir, `${who}_${i}.mp3`));
      c.my_id = id;
      c.check = (await check(line, raw)).note;
      console.log(`${who} ${i} ${c.name}: ${c.check}`);
    } catch (e) {
      c.error = e.message;
      console.log(`${who} ${i} ${c.name}: ${e.message}`);
    }
  });
  writeFileSync(join(NOTES, 'candidates.json'), JSON.stringify(cands, null, 2));
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  const rows = Object.entries(cands).map(([who, list]) => {
    const line = sampleLine(who);
    const opts = list.map((c, i) => `<div class="c"><b>${i + 1}. ${esc(c.name)}</b> <small>${esc([c.gender, c.age, c.accent].filter(Boolean).join(', '))}</small>${c.error ? `<p class="e">${esc(c.error)}</p>` : `<audio controls preload="none" src="audition/${who}_${i}.mp3"></audio>`}<small>${esc(c.description)}</small></div>`).join('');
    return `<section><h2>${who}</h2><p class="l">"${esc(line.text)}"</p><div class="g">${opts}</div></section>`;
  });
  writeFileSync(join(NOTES, 'audition.html'), `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Sakura voice audition</title><style>body{font:15px system-ui;max-width:1000px;margin:2em auto;padding:0 1em;background:#14111a;color:#eee}h2{color:#ff9db8;margin:1.4em 0 .2em}.l{color:#bbb;font-style:italic}.g{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:12px}.c{background:#221c2b;padding:10px;border-radius:8px}.c audio{width:100%;margin:6px 0}small{color:#999;display:block}.e{color:#f77}</style></head><body><h1>Sakura District - voice audition (${esc(model)})</h1><p>Each speaker reads one of their own lines. Tell Claude a number for each speaker.</p>${rows.join('')}</body></html>`);
  console.log(`model ${model}; page: ${join(NOTES, 'audition.html')}`);
}

// ---------------------------------------------------------------------------------------------
// voices
// ---------------------------------------------------------------------------------------------

async function voice(line, model, cast) {
  const id = cast[line.who];
  if (!id) return `${line.id}: no voice for ${line.who}`;
  const takes = Number(process.env.TAKES) || 2;
  const res = [];
  for (let t = 0; t < takes; t++) {
    try {
      const f = join(TMP, `${line.id}.${t}.mp3`);
      writeFileSync(f, await tts(id, line.say, model));
      const c = await check(line, f);
      res.push({ f, ...c });
      if (c.score > 0.97) break; // word-perfect: no need for another take
    } catch (e) {
      console.log(`  ${line.id} take ${t}: ${e.message}`);
    }
  }
  if (!res.length) return `${line.id}: FAILED`;
  res.sort((a, b) => b.score - a.score);
  level(res[0].f, join(ROOT, 'public/sakura/voice', `${line.id}.mp3`));
  return `${line.id}: ${res[0].note} (${res.length} takes)`;
}

// ---------------------------------------------------------------------------------------------
// music
// ---------------------------------------------------------------------------------------------

async function cue(c) {
  const sec = c.seconds ?? 60;
  // loops are made a little long, then cut to the exact length with a crossfaded seam
  const ask = c.loop ? sec + 6 : sec;
  const takes = Number(process.env.TAKES) || 2;
  const got = [];
  for (let t = 0; t < takes; t++) {
    try {
      const buf = await el('/v1/music?output_format=mp3_44100_192', { method: 'POST', json: { prompt: c.prompt, music_length_ms: ask * 1000, force_instrumental: true }, raw: true });
      const f = join(TMP, `${c.id}.${t}.mp3`);
      writeFileSync(f, buf);
      got.push(f);
    } catch (e) {
      console.log(`  ${c.id} take ${t}: ${e.message}`);
    }
  }
  if (!got.length) return `${c.id}: FAILED`;
  // every take is kept for listening; take 0 goes in the game unless PICK says otherwise
  const pick = got[Number(process.env.PICK) || 0] ?? got[0];
  got.forEach((f, i) => ff(['-i', f, '-c', 'copy', join(NOTES, `music_${c.id}_${i}.mp3`)]));
  const out = join(ROOT, 'public/sakura/music', `${c.id}.mp3`);
  const X = 3; // crossfade seconds at the seam
  if (c.loop) {
    // body = [X, sec+X), its last X seconds blended with [0, X) so the end flows into the start
    ff(['-i', pick, '-filter_complex', `[0:a]atrim=0:${X},asetpts=PTS-STARTPTS,afade=t=in:d=${X}[head];[0:a]atrim=${X}:${sec + X},asetpts=PTS-STARTPTS[body];[body]asplit[b1][b2];[b1]atrim=0:${sec - X},asetpts=PTS-STARTPTS[main];[b2]atrim=${sec - X}:${sec},asetpts=PTS-STARTPTS,afade=t=out:d=${X}[tail];[tail][head]amix=inputs=2:normalize=0[seam];[main][seam]concat=n=2:v=0:a=1,loudnorm=I=-19:TP=-1.5:LRA=11[o]`, '-map', '[o]', '-ac', '2', '-ar', '44100', '-b:a', '128k', out]);
  } else {
    ff(['-i', pick, '-af', `atrim=0:${sec},afade=t=in:d=0.05,areverse,afade=t=in:d=2,areverse,loudnorm=I=-19:TP=-1.5:LRA=11`, '-ac', '2', '-ar', '44100', '-b:a', '128k', out]);
  }
  return `${c.id}: ${dur(out).toFixed(3)} s (${got.length} takes)`;
}

// ---------------------------------------------------------------------------------------------

const [what, ...only] = process.argv.slice(2);
if (what === 'models') {
  for (const m of await ttsModels()) console.log(`${m.model_id}  ${m.name}  (${m.languages?.length ?? 0} languages, cost ${m.model_rates?.character_cost_multiplier ?? '?'}x)`);
  const sub = await el('/v1/user/subscription').catch(() => null);
  if (sub) console.log(`tier ${sub.tier}: ${sub.character_count}/${sub.character_limit} credits used, voices ${sub.voice_slots_used ?? '?'}/${sub.voice_limit}`);
  console.log(`lines: ${LINES.length}, characters: ${LINES.reduce((a, l) => a + l.say.length, 0)}`);
} else if (what === 'find') await find();
else if (what === 'audition') await audition();
else if (what === 'voices') {
  const cast = readJson(join(NOTES, 'cast.json'), null);
  if (!cast) throw new Error('no research_notes/sakura-revoice/cast.json yet');
  const model = await pickModel();
  const list = LINES.filter((l) => only.length === 0 || only.includes(l.id));
  console.log(`voices: ${list.length} with ${model}`);
  const res = await pool(list, 4, async (l) => { const r = await voice(l, model, cast); console.log(r); return r; });
  writeFileSync(join(NOTES, 'voices.log'), res.join('\n'));
} else if (what === 'music') {
  const list = CUES.filter((c) => only.length === 0 || only.includes(c.id));
  const res = await pool(list, 2, async (c) => { const r = await cue(c); console.log(r); return r; });
  writeFileSync(join(NOTES, 'music.log'), res.join('\n'));
} else console.log('usage: sakura-eleven.mjs models|find|audition|voices|music [ids...]');
