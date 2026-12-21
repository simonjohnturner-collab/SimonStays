// The AI team organogram (admin portal): who each agent is, what they look after,
// and what already works today versus what's still to be built. Static on purpose:
// move an item from `next` to `now` when it goes live.
const PART = ['part', 'In training'];
const SOON = ['soon', 'Starting soon'];

const SIMON = {
  id: 'simon', name: 'Simon', title: 'Founder · the human', does: 'Sets the direction, approves the big calls, and answers whatever the team can’t.',
};
const NIKKI = {
  id: 'nikki', name: 'Nikki', title: 'CIO', status: SOON,
  does: 'Oversees all the agents and works directly with Simon to keep the business running smoothly.',
  quote: 'I read everyone’s reports so you don’t have to. You’re welcome.',
  now: [],
  next: ['One daily briefing from the whole team', 'A direct line to Simon for decisions and approvals', 'Spotting when an agent is stuck or something is slipping'],
};
const TEAMS = [
  {
    name: 'Guest side', cls: 'guest', people: [
      {
        id: 'todd', name: 'Todd', title: 'Head of Sales · shop front', status: PART,
        does: 'Handles every new enquiry on the listings. Quirky, quick with a joke, and tough enough to get the sale done. What he doesn’t know, he asks Simon.',
        quote: 'I don’t do pushy. I do ‘shall I book that before someone else does?’',
        now: ['Finds homes that suit, with live dates and prices', 'Answers listing questions and passes on what he can’t', 'Takes discount requests to the host, never gives one away', 'Works out distances, and searches the web if nothing suits'],
        next: ['His own name and sales personality on the shop front (he still signs as Simon)', 'Following up enquiries that went quiet', 'A proper handover to Jeeves once the sale is done'],
        hand: 'Sale done? Over to Jeeves',
      },
      {
        id: 'jeeves', name: 'Jeeves', title: 'Concierge & butler', status: PART,
        does: 'Looks after guests from booking to checkout, 24/7: an extra clean, a towel, a hairdryer, a longer stay, or no water or electricity.',
        quote: 'The towels, sir, are already on their way. So is the weather, I’m afraid.',
        now: ['Chats to signed-in guests in My trips during their stay', 'Suggests restaurants and activities, with distances', 'Passes problems and requests to the host'],
        next: ['His own name in the chat (he still signs as Simon)', 'A portal Airbnb guests are invited to when they book', 'Arranging extra cleans, items and extensions himself', 'Rides with Eve'],
      },
    ],
  },
  {
    name: 'Host side', cls: 'host', people: [
      {
        id: 'buzzy', name: 'Buzzy', title: 'New hosts', status: SOON,
        does: 'Brings new hosts on board. The site only grows if Buzzy does the job well.',
        quote: 'Got a spare room? A cottage? A very tidy garage? Let’s talk.',
        now: [],
        next: ['Finding and contacting possible hosts', 'Walking new hosts through setting up', 'Following up until their first listing is live'],
        hand: 'Host signed up? Over to Becca',
      },
      {
        id: 'becca', name: 'Becca', title: 'Host support · listings & calendars', status: PART,
        does: 'Helps hosts with their listings, calendars and service people, and sorts out whatever gets in the way.',
        quote: 'Double booking? Not on my calendar.',
        now: ['Adds and changes bookings by chat or voice (still called Simon)', 'Finds free units and answers calendar questions', 'Puts a floating booking on the last free unit'],
        next: ['Helping write and improve listings', 'Managing service people by chat'],
      },
      {
        id: 'clement', name: 'Clement', title: 'Head of Cleaning & repairs', status: PART,
        does: 'In charge of all cleaning: who cleans where, checking the reports, getting repairs done, and deposit refunds.',
        quote: 'I saw that crumb. We both saw that crumb.',
        now: ['Guides cleaners through their report, in their language', 'Chases late arrivals and flags issues', 'Finds repairs in reports and suggests who should fix them'],
        next: ['Allocating cleaners himself', 'Recommending deposit refunds from the report (done by hand under Refunds for now)', 'Messaging repair people automatically'],
      },
    ],
  },
];

// Cartoon portraits, drawn here so there are no image files or real faces to manage.
const Eyes = ({ y = 58 }) => <g fill="#26303a"><circle cx="50" cy={y} r="2.8" /><circle cx="70" cy={y} r="2.8" /></g>;
const Smile = ({ d = 'M50 71 Q60 80 70 71' }) => <path d={d} fill="none" stroke="#7a2e2a" strokeWidth="2.6" strokeLinecap="round" />;
const Body = ({ c }) => <path d="M18 122 Q20 92 48 89 H72 Q100 92 102 122 Z" fill={c} />;
const Head = ({ c }) => <g fill={c}><rect x="51" y="78" width="18" height="17" rx="7" /><circle cx="37" cy="60" r="5" /><circle cx="83" cy="60" r="5" /><ellipse cx="60" cy="57" rx="23" ry="27" /></g>;
const Shirt = () => <path d="M49 89 L60 103 L71 89 Z" fill="#fff" />;

const FACES = {
  simon: ['#cfe8d6', <g key="g">
    <Body c="#1a7a3a" /><Head c="#efc29f" /><Shirt />
    <path d="M36 53 Q35 27 60 27 Q85 27 84 53 Q78 41 66 41 Q48 43 36 53 Z" fill="#6b4a32" /><Eyes /><Smile />
    <path d="M42 26 L46 13 L54 21 L60 10 L66 21 L74 13 L78 26 Z" fill="#f5c542" stroke="#c99a1c" strokeWidth="1.5" strokeLinejoin="round" /></g>],
  nikki: ['#dcd8f5', <g key="g">
    <path d="M32 92 Q26 24 60 24 Q94 24 88 92 Z" fill="#2b2130" /><Body c="#3f3a78" /><Head c="#a8704a" /><Shirt />
    <path d="M37 53 Q38 29 62 30 Q82 31 83 53 Q70 48 62 38 Q54 50 37 53 Z" fill="#2b2130" /><Eyes /><Smile />
    <g fill="none" stroke="#fff" strokeWidth="2.2"><circle cx="50" cy="58" r="7.5" /><circle cx="70" cy="58" r="7.5" /><path d="M57.5 58 H62.5" /></g>
    <path d="M37 60 Q34 78 52 78" fill="none" stroke="#5d6675" strokeWidth="2.4" /><circle cx="53" cy="78" r="2.6" fill="#5d6675" /></g>],
  todd: ['#ffe0c2', <g key="g">
    <Body c="#1f3f73" /><Head c="#f2c6a0" /><Shirt /><path d="M57 94 H63 L66 116 L60 121 L54 116 Z" fill="#e2572b" />
    <path d="M36 52 Q32 22 62 24 Q90 18 84 52 Q80 40 70 38 Q48 42 36 52 Z" fill="#d08b2c" />
    <g stroke="#8d5a17" strokeWidth="2.6" strokeLinecap="round"><path d="M45 50 L54 51" /><path d="M66 48 L75 45" /></g><Eyes />
    <path d="M48 69 Q61 74 73 66 Q69 82 58 80 Q50 78 48 69 Z" fill="#fff" stroke="#7a2e2a" strokeWidth="2" strokeLinejoin="round" /></g>],
  jeeves: ['#d9e2ea', <g key="g">
    <Body c="#1d232b" /><Head c="#f0cdb2" /><Shirt /><path d="M60 95 L48 89 V101 Z M60 95 L72 89 V101 Z" fill="#111" />
    <path d="M36 56 Q34 34 46 31 Q40 42 41 55 Z M84 56 Q86 34 74 31 Q80 42 79 55 Z" fill="#b9bfc6" />
    <g stroke="#8b929a" strokeWidth="2.4" strokeLinecap="round"><path d="M45 50 H54" /><path d="M66 47 Q71 44 75 47" /></g><Eyes />
    <path d="M60 69 Q52 65 46 72 Q54 75 60 71 Q66 75 74 72 Q68 65 60 69 Z" fill="#8b929a" /><Smile d="M55 77 Q60 80 65 77" />
    <circle cx="70" cy="58" r="7.5" fill="none" stroke="#c99a1c" strokeWidth="2" /><path d="M77 61 Q82 78 78 92" fill="none" stroke="#c99a1c" strokeWidth="1.4" /></g>],
  buzzy: ['#fff0ad', <g key="g">
    <Body c="#f5b921" /><path d="M22 105 H98 L101 114 H19 Z" fill="#2b2b2b" /><Head c="#8a5a3c" />
    <path d="M35 55 Q30 36 41 32 Q44 21 55 25 Q63 17 71 25 Q82 23 82 35 Q90 42 85 55 Q79 42 60 42 Q41 42 35 55 Z" fill="#241a16" />
    <g fill="none" stroke="#2b2b2b" strokeWidth="2.4" strokeLinecap="round"><path d="M49 25 Q46 13 38 11" /><path d="M71 25 Q74 13 82 11" /></g><g fill="#f5b921" stroke="#2b2b2b" strokeWidth="1.5"><circle cx="37" cy="10" r="4" /><circle cx="83" cy="10" r="4" /></g>
    <Eyes /><path d="M48 68 Q60 72 72 68 Q70 83 60 83 Q50 83 48 68 Z" fill="#fff" stroke="#5d211d" strokeWidth="2" strokeLinejoin="round" /></g>],
  becca: ['#ffd9df', <g key="g">
    <circle cx="60" cy="19" r="11" fill="#a8412a" /><Body c="#2a8c8c" /><Head c="#f6d3bb" />
    <path d="M36 57 Q32 25 60 25 Q88 25 84 57 Q80 41 60 39 Q40 41 36 57 Z" fill="#a8412a" />
    <path d="M52 16 L74 9" stroke="#f5b921" strokeWidth="4" strokeLinecap="round" /><path d="M74 9 L79 7.5" stroke="#26303a" strokeWidth="3" strokeLinecap="round" />
    <Eyes /><g fill="#d98a6d"><circle cx="46" cy="66" r="1.3" /><circle cx="50" cy="67.5" r="1.3" /><circle cx="70" cy="67.5" r="1.3" /><circle cx="74" cy="66" r="1.3" /></g><Smile />
    <path d="M48 89 L56 118 M72 89 L64 118" stroke="#17585a" strokeWidth="2.5" /><rect x="51" y="105" width="18" height="15" rx="2.5" fill="#fff" /><path d="M51 105 H69 V110 H51 Z" fill="#cc4444" /></g>],
  clement: ['#cdeaf2', <g key="g">
    <Body c="#e9eef2" /><path d="M42 91 V122 H78 V91 L70 97 H50 Z" fill="#2d7fb0" /><Head c="#6f452e" />
    <path d="M37 47 Q38 28 60 28 Q82 28 83 47 Q60 39 37 47 Z" fill="#2d7fb0" /><path d="M34 47 Q60 37 88 47 Q92 51 86 52 Q60 44 36 52 Z" fill="#1f5f86" />
    <Eyes /><path d="M50 69 Q60 63 70 69 Q66 73 60 71 Q54 73 50 69 Z" fill="#221611" /><Smile d="M53 76 Q60 80 67 76" />
    <path d="M97 122 L103 72" stroke="#a9743f" strokeWidth="4" strokeLinecap="round" /><path d="M96 74 L110 76 L114 54 L95 52 Z" fill="#f0c75e" stroke="#c99a1c" strokeWidth="1.5" /></g>],
};

function Face({ id, name }) {
  const [bg, art] = FACES[id];
  const clip = `ai-face-${id}`;
  return (
    <svg className="ai-face" viewBox="0 0 120 120" role="img" aria-label={`Cartoon portrait of ${name}`}>
      <defs><clipPath id={clip}><circle cx="60" cy="60" r="60" /></clipPath></defs>
      <g clipPath={`url(#${clip})`}><rect width="120" height="120" fill={bg} />{art}</g>
    </svg>
  );
}

function List({ title, items, cls }) {
  if (!items || !items.length) return null;
  return <div className={`ai-list ${cls}`}><h4>{title}</h4><ul>{items.map((t) => <li key={t}>{t}</li>)}</ul></div>;
}

function Person({ p, wide }) {
  return (
    <article className={`ai-card${wide ? ' wide' : ''}`}>
      <div className="ai-top">
        <Face id={p.id} name={p.name} />
        <div>
          <h3>{p.name}</h3>
          <div className="ai-title">{p.title}</div>
          {p.status && <span className={`ai-status ${p.status[0]}`}>{p.status[1]}</span>}
        </div>
      </div>
      <p>{p.does}</p>
      {p.quote && <p className="ai-quote">“{p.quote}”</p>}
      <List title="Does today" items={p.now} cls="now" />
      <List title="Still to come" items={p.next} cls="next" />
      {p.hand && <div className="ai-hand">{p.hand} →</div>}
    </article>
  );
}

export default function AdminTeam() {
  return (
    <div className="ai-org">
      <Person p={SIMON} wide />
      <div className="ai-line" />
      <Person p={NIKKI} wide />
      <div className="ai-line" />
      <div className="ai-teams">
        {TEAMS.map((t) => (
          <section key={t.name} className={`ai-team ${t.cls}`}>
            <h2>{t.name}</h2>
            <div className="ai-people">{t.people.map((p) => <Person key={p.id} p={p} />)}</div>
          </section>
        ))}
      </div>
    </div>
  );
}
