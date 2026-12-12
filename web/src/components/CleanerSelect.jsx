import { useState } from 'react';

// A drop-down of every cleaner that always lists them all, even when one is
// already chosen (a type-ahead box only suggests names matching what's in it).
// "Someone else…" switches to typing a name that isn't in the list yet.
// With `commit`, a typed name is only passed on when done (Enter or leaving the
// box), for places that save straight away.
export default function CleanerSelect({ value, cleaners = [], onChange, placeholder = '— No cleaner —', autoFocus = false, commit = false, ...rest }) {
  const v = value || '';
  const names = cleaners.includes(v) || !v ? cleaners : [v, ...cleaners];
  const [typing, setTyping] = useState(false);
  const [text, setText] = useState('');
  if (typing) {
    const done = () => { setTyping(false); if (commit && text.trim()) onChange(text.trim()); };
    return <input autoFocus value={commit ? text : v} placeholder="Type the cleaner’s name"
      onChange={(e) => (commit ? setText(e.target.value) : onChange(e.target.value))}
      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); done(); } if (e.key === 'Escape') { setText(''); setTyping(false); } }}
      onBlur={done} {...rest} />;
  }
  return (
    <select autoFocus={autoFocus} value={v} {...rest}
      onChange={(e) => {
        if (e.target.value !== '__other') return onChange(e.target.value);
        setText(''); setTyping(true); if (!commit) onChange('');
      }}>
      <option value="">{placeholder}</option>
      {names.map((n) => <option key={n} value={n}>{n}</option>)}
      <option value="__other">Someone else…</option>
    </select>
  );
}
