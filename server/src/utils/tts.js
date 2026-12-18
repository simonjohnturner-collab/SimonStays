// Natural-sounding speech for the cleaner's voice walk-through (clean.html).
// Uses Microsoft Azure's neural voices when AZURE_SPEECH_KEY + AZURE_SPEECH_REGION
// are set (default voice: en-ZA-LeahNeural, a South African English voice).
// Without them, enabled() is false and the page uses the phone's own voice.
const crypto = require('crypto');

const KEY = () => process.env.AZURE_SPEECH_KEY || '';
const REGION = () => process.env.AZURE_SPEECH_REGION || '';
const VOICE = () => process.env.AZURE_SPEECH_VOICE || 'en-ZA-LeahNeural';
const enabled = () => !!(KEY() && REGION());

// The walk-through repeats the same few phrases ("Yes or no?", section names…):
// keep the last 300 clips in memory so they're only paid for once per restart.
const cache = new Map();
const MAX = 300;

const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function ssml(text) {
  const v = VOICE(), lang = (v.match(/^[a-z]{2}-[A-Z]{2}/) || ['en-ZA'])[0];
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${lang}"><voice name="${xml(v)}"><prosody rate="-4%">${xml(text)}</prosody></voice></speak>`;
}

// Returns an mp3 Buffer, or throws.
async function speak(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!t) throw new Error('empty');
  if (!enabled()) throw new Error('tts_off');
  const k = crypto.createHash('sha1').update(VOICE() + '|' + t).digest('hex');
  if (cache.has(k)) { const b = cache.get(k); cache.delete(k); cache.set(k, b); return b; }
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const r = await fetch(`https://${REGION()}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST', signal: ctl.signal,
      headers: {
        'Ocp-Apim-Subscription-Key': KEY(), 'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'SimonStays',
      },
      body: ssml(t),
    });
    if (!r.ok) throw new Error('tts_http_' + r.status);
    const buf = Buffer.from(await r.arrayBuffer());
    cache.set(k, buf); if (cache.size > MAX) cache.delete(cache.keys().next().value);
    return buf;
  } finally { clearTimeout(timer); }
}

module.exports = { enabled, speak, ssml };
