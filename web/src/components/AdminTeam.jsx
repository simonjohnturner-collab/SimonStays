// The AI team organogram (admin portal): who each agent is, what they look after,
// and what already works today versus what's still to be built. Static on purpose:
// move an item from `next` to `now` when it goes live.
import { useState } from 'react';
import { api } from '../api';
import Face from './AgentFace.jsx';

const PART = ['part', 'In training'];
const SOON = ['soon', 'Starting soon'];

const SIMON = {
  id: 'simon', name: 'Simon', title: 'Founder · the human', does: 'Sets the direction, approves the big calls, and answers whatever the team can’t.',
};
const NIKKI = {
  id: 'nikki', name: 'Nikki', title: 'CIO', status: PART,
  does: 'Oversees all the agents and works directly with Simon to keep the business running smoothly.',
  quote: 'I read everyone’s reports so you don’t have to. You’re welcome.',
  now: ['Emails Simon one briefing from the whole team at 07:00 every day', 'Lists what needs a decision, with links', 'Flags calendars, repairs and reminders that look stuck'],
  next: ['A direct line to Simon for decisions and approvals', 'Following up on what she flagged the day before'],
};
const TEAMS = [
  {
    name: 'Guest side', cls: 'guest', people: [
      {
        id: 'todd', name: 'Todd', title: 'Head of Sales · shop front', status: PART,
        does: 'Handles every new enquiry on the listings. Quirky, quick with a joke, and tough enough to get the sale done. What he doesn’t know, he asks Simon.',
        quote: 'I don’t do pushy. I do ‘shall I book that before someone else does?’',
        now: ['Introduces himself to visitors, on listings and at checkout', 'Finds homes that suit, with live dates and prices', 'Answers listing questions and passes on what he can’t', 'Takes discount requests to the host, never gives one away', 'Works out distances, and searches the web if nothing suits'],
        next: ['Following up enquiries that went quiet'],
        hand: 'Sale done? Over to Jeeves',
      },
      {
        id: 'jeeves', name: 'Jeeves', title: 'Concierge & butler', status: PART,
        does: 'Looks after guests from booking to checkout, 24/7: an extra clean, a towel, a hairdryer, a longer stay, or no water or electricity.',
        quote: 'The towels, sir, are already on their way. So is the weather, I’m afraid.',
        now: ['Introduces himself after every booking and in the guestbook', 'Chats to signed-in guests in My trips, from booking to checkout', 'Suggests restaurants and activities, with distances', 'Passes problems and requests to the host'],
        next: ['Arranging extra cleans, items and extensions himself', 'Rides with Eve'],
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
        now: ['Adds and changes bookings by chat or voice', 'Finds free units and answers calendar questions', 'Puts a floating booking on the last free unit', 'Passes work to Clement, Todd and Jeeves once the host says yes'],
        next: ['Helping write and improve listings', 'Managing service people by chat'],
      },
      {
        id: 'clement', name: 'Clement', title: 'Head of Cleaning & repairs', status: PART,
        does: 'In charge of all cleaning: who cleans where, checking the reports, getting repairs done, and deposit refunds.',
        quote: 'I saw that crumb. We both saw that crumb.',
        now: ['Introduces himself to cleaners in their report', 'Guides cleaners through their report, in their language', 'Chases late arrivals and flags issues', 'Finds repairs in reports and suggests who should fix them', 'Updates the damage records when Becca tells him what’s fixed or broken'],
        next: ['Allocating cleaners himself', 'Recommending deposit refunds from the report (done by hand under Refunds for now)', 'Messaging repair people automatically'],
      },
    ],
  },
];

function List({ title, items, cls }) {
  if (!items || !items.length) return null;
  return <div className={`ai-list ${cls}`}><h4>{title}</h4><ul>{items.map((t) => <li key={t}>{t}</li>)}</ul></div>;
}

function Briefing() {
  const [state, setState] = useState('');
  const go = async () => {
    setState('busy');
    try { await api.adminBriefing(); setState('Sent. Check your inbox.'); } catch (e) { setState((e.data && e.data.message) || 'It didn’t send. Please try again.'); }
  };
  return <p><button className="secondary" style={{ width: 'auto' }} disabled={state === 'busy'} onClick={go}>{state === 'busy' ? 'Nikki is writing…' : 'Email me a briefing now'}</button>{state && state !== 'busy' && <span className="small" style={{ marginLeft: 8 }}>{state}</span>}</p>;
}

function Person({ p, wide, children }) {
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
      {children}
      {p.hand && <div className="ai-hand">{p.hand} →</div>}
    </article>
  );
}

export default function AdminTeam() {
  return (
    <div className="ai-org">
      <Person p={SIMON} wide />
      <div className="ai-line" />
      <Person p={NIKKI} wide><Briefing /></Person>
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
