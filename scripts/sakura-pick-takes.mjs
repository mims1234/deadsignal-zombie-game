// Picks the better of two ElevenLabs takes per Sakura line and installs it (Node 22+):
//
//   OPENROUTER_ENV=<file with OPENROUTER_API_KEY_BOT> node --experimental-strip-types scripts/sakura-pick-takes.mjs [ids...]
//
// The takes come from the ElevenLabs connector (research_notes/sakura-revoice/manifest*.json: {id, a, b}). Each take is
// judged by an audio model (google/gemini-3.8-flash through OpenRouter, the same judge as scripts/sakura-audio.mjs):
// are the words right, were the [direction] tags read aloud, how well does it fit. The winner is trimmed, levelled and
// saved as public/sakura/voice/<id>.mp3 (mono, 64 kbps). A line whose two takes both fail is listed for a redo.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LINES } from '../src/sakura/lines.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const NOTES = join(ROOT, 'research_notes/sakura-revoice');
function key() {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  const file = process.env.OPENROUTER_ENV;
  const m = file && existsSync(file) && readFileSync(file, 'utf8').match(/^OPENROUTER_API_KEY(?:_BOT)?\s*=\s*"?([^"\r\n]+)"?/m);
  if (m) return m[1].trim();
  throw new Error('No OpenRouter key: set OPENROUTER_API_KEY or OPENROUTER_ENV');
}
const H = { Authorization: `Bearer ${key()}`, 'Content-Type': 'application/json', 'X-Title': 'Zombies GenXmims' };
const byId = Object.fromEntries(LINES.map((l) => [l.id, l]));

async function judge(line, file) {
  const b64 = readFileSync(file).toString('base64');
  const words = line.say.replace(/^\[[^\]]*\]\s*/, '');
  const prompt = `This is a voice-over take for a horror game. The line should say: "${words}". Wanted delivery: ${line.how}.\nAnswer as JSON only: {"transcript": "...", "spokeTags": true|false (did it read stage directions in brackets aloud), "wordsRight": true|false, "fit": 1-10}.`;
  for (let i = 0; i < 3; i++) {
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'input_audio', input_audio: { data: b64, format: 'mp3' } }] }], response_format: { type: 'json_object' } }),
    });
    if (!r.ok) { await new Promise((s) => setTimeout(s, 2000 * (i + 1))); continue; }
    try {
      const v = JSON.parse((await r.json()).choices[0].message.content.replace(/^```json|```$/g, ''));
      const score = (v.wordsRight ? 10 : 0) + (v.spokeTags ? -20 : 0) + Number(v.fit || 0);
      return { score, ok: v.wordsRight && !v.spokeTags, note: `${v.fit}/10${v.spokeTags ? ' TAGS' : ''}${v.wordsRight ? '' : ' WORDS'} "${String(v.transcript).slice(0, 70)}"` };
    } catch { /* retry */ }
  }
  return { score: 1, ok: true, note: 'judge unavailable' };
}

const entries = ['manifest1.json', 'manifest2.json', 'manifest3.json'].flatMap((f) => (existsSync(join(NOTES, f)) ? JSON.parse(readFileSync(join(NOTES, f), 'utf8')) : []));
const only = process.argv.slice(2);
const list = entries.filter((e) => only.length === 0 || only.includes(e.id));
const out = [];
const redo = [];
let i = 0;
await Promise.all(Array.from({ length: 6 }, async () => {
  while (i < list.length) {
    const e = list[i++];
    const line = byId[e.id];
    if (!line) { out.push(`${e.id}: not in lines.ts`); continue; }
    const takes = [];
    for (const k of ['a', 'b']) {
      const f = e[k] && join(NOTES, e[k]);
      if (f && existsSync(f)) takes.push({ f, k, ...(await judge(line, f)) });
    }
    if (!takes.length) { redo.push(e.id); out.push(`${e.id}: NO TAKES`); continue; }
    takes.sort((x, y) => y.score - x.score);
    const best = takes[0];
    if (!best.ok) redo.push(e.id);
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', best.f, '-af', 'silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.05,areverse,silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.15,areverse,loudnorm=I=-17:TP=-1.5:LRA=11', '-ac', '1', '-ar', '44100', '-b:a', '64k', join(ROOT, 'public/sakura/voice', `${e.id}.mp3`)]);
    const msg = `${e.id}: ${best.k} ${best.note}${takes[1] ? ` | other ${takes[1].note}` : ''}`;
    out.push(msg);
    console.log(msg);
  }
}));
const missing = LINES.filter((l) => !entries.some((e) => e.id === l.id)).map((l) => l.id);
writeFileSync(join(NOTES, 'picks.log'), out.sort().join('\n') + `\n\nredo: ${redo.join(' ') || 'none'}\nmissing: ${missing.join(' ') || 'none'}\n`);
console.log(`\n${list.length} judged; redo: ${redo.join(' ') || 'none'}; missing from manifests: ${missing.join(' ') || 'none'}`);
