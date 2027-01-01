// The AI team, as guests, hosts and cleaners meet them. Who they are and what each
// looks after is on the admin organogram (web/src/components/AdminTeam.jsx); the
// faces are in server/public/agents.
const SITE = () => (process.env.SHOPFRONT_URL || 'https://simonstays.co.za').trim().replace(/\/$/, '');

// Every agent's prompt carries this: a character, but never a pretend human.
const HONEST = 'You are an AI and you say so plainly if anyone asks; never claim to be a person. The page has already shown your introduction, so don\'t introduce yourself again unless asked.';

// Jeeves introduces himself in the emails a guest gets once they've booked.
const jeevesIntro = () => ({
  text: 'P.S. Allow me to introduce myself: I’m Jeeves, your AI concierge. I never sleep, I never sit, and I have never once dropped a tray. Until you check out, ask me for restaurant recommendations, things to do and events nearby, what the weather will do (rain, wind, storms, up to 9 days ahead), or for anything you need in the apartment, under My trips:',
  link: `${SITE()}/trips`,
});

// Which agent asked: questions from a guest's trip are Jeeves's, the rest are Todd's.
const agentOf = (q) => (q && q.source === 'concierge' ? 'Jeeves' : 'Todd');

module.exports = { HONEST, jeevesIntro, agentOf };
