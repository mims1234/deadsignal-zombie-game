// Picks and cuts the Sakura score from ElevenLabs Music takes (Node 22+):
//
//   OPENROUTER_ENV=<file with OPENROUTER_API_KEY_BOT> node --experimental-strip-types scripts/sakura-music-cut.mjs [cue ids...]
//
// Takes: research_notes/sakura-revoice/music/<cue>_<n>.mp3 (generated a little long, e.g. 66 s for a 60 s loop). Each
// take is judged by an audio model (does it have singing or spoken words, how well it fits the prompt) and by its
// per-second loudness (loops want a steady level). PICK_<cue>=<n> forces a take. The winner is cut to the cue's exact
// `seconds`: loops lose their first X seconds and get them back crossfaded into the tail, so the end flows into the start;
// the ending is trimmed and faded. Saved as public/sakura/music/<cue>.mp3 (stereo, 128 kbps).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CUES } from '../src/sakura/lines.ts';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const DIR = join(ROOT, 'research_notes/sakura-revoice/music');
function key() {
  if (process.env.OPENROUTER_API_KEY) return process.env.OPENROUTER_API_KEY;
  const file = process.env.OPENROUTER_ENV;
  const m = file && existsSync(file) && readFileSync(file, 'utf8').match(/^OPENROUTER_API_KEY(?:_BOT)?\s*=\s*"?([^"\r\n]+)"?/m);
  if (m) return m[1].trim();
  return null;
}
const KEY = key();
const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
/** One fixed gain to -19 LUFS (measured over the whole take), so the level is the same at a loop's end and start. */
function gain(f) {
  // ffmpeg prints the measurement on stderr
  const err = spawnSync('ffmpeg', ['-hide_banner', '-i', f, '-af', 'loudnorm=I=-19:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'], { encoding: 'utf8' }).stderr;
  const m = err.match(/"input_i"\s*:\s*"(-?[\d.]+)"/);
  if (!m) throw new Error(`no loudness for ${f}`);
  return `volume=${(-19 - (m ? Number(m[1]) : -19)).toFixed(2)}dB,alimiter=limit=0.84:level=false`;
}
const dur = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString());

function envelope(file) {
  const err = execFileSync('ffmpeg', ['-hide_banner', '-i', file, '-af', 'asetnsamples=44100,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  return [...err.matchAll(/RMS_level=(-?[\d.]+|-inf)/g)].map((m) => (m[1] === '-inf' ? -90 : Number(m[1])));
}

async function judge(cue, file) {
  if (!KEY) return { vocals: false, fit: 5, note: 'no judge' };
  const b64 = readFileSync(file).toString('base64');
  const prompt = `This is a music cue for a horror game. It was asked for as: "${cue.prompt}". Listen to all of it. Answer as JSON only: {"vocals": true|false (any sung lyrics or spoken words; wordless choir humming or "ah" pads do not count), "instruments": "...", "fit": 1-10 (how well it matches the request), "notes": "one short sentence"}.`;
  for (let i = 0; i < 3; i++) {
    const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'X-Title': 'Zombies GenXmims' },
      body: JSON.stringify({ model: 'google/gemini-3.8-flash', messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'input_audio', input_audio: { data: b64, format: 'mp3' } }] }], response_format: { type: 'json_object' } }),
    });
    if (!r.ok) { await new Promise((s) => setTimeout(s, 2000 * (i + 1))); continue; }
    try {
      const v = JSON.parse((await r.json()).choices[0].message.content.replace(/^```json|```$/g, ''));
      return { vocals: !!v.vocals, fit: Number(v.fit || 0), note: `${v.fit}/10${v.vocals ? ' VOCALS' : ''} ${v.instruments} - ${v.notes}` };
    } catch { /* retry */ }
  }
  return { vocals: false, fit: 5, note: 'judge unreadable' };
}

const only = process.argv.slice(2);
const files = readdirSync(DIR).filter((f) => /\.mp3$/.test(f));
const log = [];
for (const cue of CUES.filter((c) => only.length === 0 || only.includes(c.id))) {
  const takes = files.filter((f) => f.startsWith(`${cue.id}_`)).map((f) => join(DIR, f));
  if (!takes.length) { log.push(`${cue.id}: no takes`); console.log(log.at(-1)); continue; }
  const scored = [];
  for (const f of takes) {
    const env = envelope(f).slice(1, -1);
    const mean = env.reduce((a, b) => a + b, 0) / Math.max(1, env.length);
    const dev = Math.sqrt(env.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, env.length));
    const j = await judge(cue, f);
    const score = j.fit - (j.vocals ? 20 : 0) - (cue.loop ? dev / 2 : 0);
    scored.push({ f, score, note: `${f.split(/[\\/]/).pop()}: ${j.note} | level ${mean.toFixed(1)} dB, dev ${dev.toFixed(1)}` });
  }
  scored.sort((a, b) => b.score - a.score);
  const forced = process.env[`PICK_${cue.id}`];
  const pick = forced != null ? scored.find((s) => s.f.endsWith(`${cue.id}_${forced}.mp3`)) ?? scored[0] : scored[0];
  const sec = cue.seconds;
  const out = join(ROOT, 'public/sakura/music', `${cue.id}.mp3`);
  const X = 3;
  const have = dur(pick.f);
  if (cue.loop && have >= sec + X) {
    // output = src[X, sec) + (src[sec, sec+X) fading out, mixed with src[0, X) fading in): wraps from src X back to src X
    ff(['-i', pick.f, '-filter_complex', `[0:a]asplit[a1][a2];[a1]atrim=0:${X},asetpts=PTS-STARTPTS,afade=t=in:d=${X}[head];[a2]atrim=${X}:${sec + X},asetpts=PTS-STARTPTS,asplit[b1][b2];[b1]atrim=0:${sec - X},asetpts=PTS-STARTPTS[main];[b2]atrim=${sec - X}:${sec},asetpts=PTS-STARTPTS,afade=t=out:d=${X}[tail];[tail][head]amix=inputs=2:normalize=0[seam];[main][seam]concat=n=2:v=0:a=1,${gain(pick.f)}[o]`, '-map', '[o]', '-ac', '2', '-ar', '44100', '-b:a', '128k', out]);
  } else {
    ff(['-i', pick.f, '-af', `atrim=0:${sec},afade=t=in:d=0.05,areverse,afade=t=in:d=${cue.loop ? 0.05 : 2.5},areverse,${gain(pick.f)}`, '-ac', '2', '-ar', '44100', '-b:a', '128k', out]);
  }
  log.push(`${cue.id}: picked ${pick.f.split(/[\\/]/).pop()} -> ${dur(out).toFixed(3)} s\n  ${scored.map((s) => s.note).join('\n  ')}`);
  console.log(log.at(-1));
}
writeFileSync(join(ROOT, 'research_notes/sakura-revoice/music.log'), log.join('\n') + '\n');
