require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const cron = require('node-cron');

const prisma = require('./lib/prisma');
const { syncAll } = require('./utils/sync');

const app = express();
app.set('trust proxy', 1); // behind Render's proxy (correct https in req.protocol)
// The admin web app is a separate origin (simonstays.onrender.com) that embeds
// images served by this API via <img>. Helmet's default CORP of "same-origin"
// blocks that cross-origin embedding, so photos render as broken. Allow it.
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors());
app.use(express.json({ limit: '12mb' })); // room for base64 photo uploads

app.get('/health', (req, res) => res.json({ ok: true, service: 'staysync', time: new Date().toISOString() }));

// Search engines: what they may list, and the addresses of every public page.
const seo = require('./utils/seo');
app.use(seo.noindex);
app.get('/robots.txt', (req, res) => res.type('text/plain').send(seo.robots()));
app.get('/sitemap.xml', async (req, res, next) => { try { res.type('application/xml').send(await seo.sitemap()); } catch (e) { next(e); } });
app.get(['/favicon.svg', '/favicon.ico'], (req, res) => { res.set('Cache-Control', 'public, max-age=86400'); res.sendFile(path.join(__dirname, '../public/favicon.svg')); });

// Public feed FIRST — it must not pass through the auth'd catch-all routers below.
app.use('/feed', require('./routes/feed'));
// Photos: GET /photos/:id is public (image bytes); mount before the auth'd
// catch-all routers so it isn't shadowed. Its write routes auth themselves.
app.use('/photos', require('./routes/photos'));
// Sounds: the SimonStays booking sound (scripts/make-booking-sound.js). Public, so
// Hosting can play it and hosts can download it as their WhatsApp tone.
app.use('/sounds', express.static(path.join(__dirname, '../public/sounds'), { maxAge: '7d' }));
// The AI team's faces, for the guest site and the cleaners' report.
app.use('/agents', express.static(path.join(__dirname, '../public/agents'), { maxAge: '1d' }));
app.use('/listings', require('./routes/listings'));
// Analytics: the tracker script and its events (first-party, no cookies).
app.get('/assets/track.js', (req, res) => { res.set('Cache-Control', 'public, max-age=300'); res.type('application/javascript').sendFile(path.join(__dirname, 'pages/track.js')); });
app.use('/public/track', require('./routes/track'));
// Public guest accounts (shopfront login → "my trips"). Mount before /public so
// its paths are matched first (the /public router has no /account/* routes).
app.use('/public/account/messages', require('./routes/guestMessages'));
app.use('/public/thread', require('./routes/guestThread'));
app.use('/public/rate', require('./routes/guestRating'));
app.use('/public/deposit', require('./routes/guestDeposit'));
app.use('/public/statement', require('./routes/guestStatement'));
app.use('/public/cleaning', require('./routes/cleanerJob'));
app.use('/public/translate', require('./routes/publicTranslate'));
app.use('/public/documents', require('./routes/documents').publicRouter);
app.use('/public/account', require('./routes/guestAuth'));
// Paygate PayWeb3 callbacks (notify + guest return) — public, verified with Paygate.
app.use('/public/paygate', require('./routes/paygate'));
// The guestbook: guests fill in their details for an upcoming stay.
app.use('/public/guestbook', require('./routes/guestbook'));
// Ask Todd (AI guest Q&A on the shopfront) — public, rate-limited.
app.use('/public/ask', require('./routes/ask'));
app.use('/referral', require('./routes/referral'));
app.use(require('./routes/notice')); // forwarded notices: the host's OK before guests are told
app.use(require('./routes/fix')); // repair jobs: /fix/:token (host) and /team/fix/:token (contractor)
// Township Stays: listings, contact clicks, host payments' Paygate return.
app.use('/public/township', require('./routes/township').pub);
// SimonSells: units for sale, and buyers' enquiries (to SimonStays).
app.use('/public/sells', require('./routes/sells'));
// Public shopfront API (no auth) — mount before the auth'd catch-all routers.
app.use('/public', require('./routes/public'));

// Public guest "Report an issue" page — self-contained HTML served from the
// backend so it has an instant URL and talks to /public/forms same-origin.
const FORMS_CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'";
const reportHtml = fs.readFileSync(path.join(__dirname, 'pages/report.html'), 'utf8');
const cleanHtml = fs.readFileSync(path.join(__dirname, 'pages/clean.html'), 'utf8');
const repairHtml = fs.readFileSync(path.join(__dirname, 'pages/repair.html'), 'utf8');
app.get(['/report', '/report/damage'], (req, res) => {
  res.setHeader('Content-Security-Policy', FORMS_CSP);
  res.setHeader('Cache-Control', 'no-cache, must-revalidate'); // cleaners always get the latest form logic
  res.type('html').send(reportHtml);
});
// Cleaners and contractors: /team/clean and /team/repair (no sign-in). The
// older /clean and /repair links already in WhatsApp groups keep working.
app.get(['/team/clean', '/clean', '/report/clean'], (req, res) => {
  res.setHeader('Content-Security-Policy', FORMS_CSP);
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('html').send(cleanHtml);
});
// A cleaner's link from their WhatsApp: opens the clean report for that clean,
// filled in, with "I've arrived" first. (The report page reads ?job=.)
app.get('/team/job/:token', async (req, res) => {
  try {
    const jobs = require('./utils/cleaningJobs');
    const key = jobs.keyFromJobToken(req.params.token) || jobs.keyFromPracticeToken(req.params.token);
    const found = key && await jobs.jobByKey(key);
    if (!found) return res.redirect(302, '/team/clean');
    res.redirect(302, `/team/clean?host=${encodeURIComponent(found.job.hostId)}&job=${encodeURIComponent(req.params.token)}`);
  } catch (e) { res.redirect(302, '/team/clean'); }
});
// All of a cleaner's cleans on a day (the link in the 06:30 change summary).
const cleanDayHtml = fs.readFileSync(path.join(__dirname, 'pages/cleanday.html'), 'utf8');
app.get('/team/day/:token', (req, res) => {
  res.setHeader('Content-Security-Policy', FORMS_CSP);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.type('html').send(cleanDayHtml);
});
app.get(['/team/repair', '/repair', '/report/repair'], (req, res) => {
  res.setHeader('Content-Security-Policy', FORMS_CSP);
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('html').send(repairHtml);
});

// Public booking site (shopfront). Self-contained page; talks to /public API
// same-origin. Needs Leaflet (cdnjs) + Esri basemap tiles for the map view.
const STAY_CSP = "default-src 'self'; img-src 'self' data: blob: https://server.arcgisonline.com https://*.arcgisonline.com; " +
  "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; " +
  "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; " +
  "font-src 'self' data:; connect-src 'self'";
// Where the admin app lives, for the shopfront's "Become a host" link.
// Always an absolute https URL — a bare host (e.g. "app.example.com") would be
// treated as a relative path in the shopfront links and break the button.
const RAW_ADMIN = (process.env.ADMIN_URL || 'https://simonstays.onrender.com').trim().replace(/\/$/, '');
const ADMIN_URL = /^https?:\/\//i.test(RAW_ADMIN) ? RAW_ADMIN : ('https://' + RAW_ADMIN);
const stayHtml = fs.readFileSync(path.join(__dirname, 'pages/stay.html'), 'utf8').replace(/__ADMIN_URL__/g, ADMIN_URL);

// Hosting: the host app, built into hosting-dist (scripts/build-hosting.js) and
// served on this domain at /hosting — same origin as the guest site, so one
// sign-in covers both and "Switch to hosting / travelling" is instant. If the
// build is missing, send hosts to the old address instead of a blank page.
const HOSTING_DIR = path.join(__dirname, '../hosting-dist');
const HOSTING_INDEX = path.join(HOSTING_DIR, 'index.html');
const hostingBuilt = () => fs.existsSync(HOSTING_INDEX);
const HOSTING_CSP = "default-src 'self'; img-src 'self' data: blob: https://*.arcgisonline.com; " +
  "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; script-src 'self' https://cdnjs.cloudflare.com; " +
  "font-src 'self' data: https://cdnjs.cloudflare.com; connect-src 'self' https://nominatim.openstreetmap.org; " +
  "frame-src 'self' blob:; object-src 'none'; base-uri 'self'";
// Lets the old static site check the new home is live before redirecting there.
app.get('/hosting-ready', (req, res) => res.json({ ready: hostingBuilt() }));
app.use('/hosting', (req, res, next) => {
  if (!hostingBuilt()) return res.redirect(302, ADMIN_URL + (req.path === '/' ? '' : req.path));
  res.setHeader('Content-Security-Policy', HOSTING_CSP);
  next();
}, express.static(HOSTING_DIR, { index: false, maxAge: '1y', immutable: true }));
app.get(['/hosting', '/hosting/*'], (req, res) => {
  // Any in-app address (/hosting/calendar, /hosting/reports/…) gets the app shell.
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.sendFile(HOSTING_INDEX);
});
// Terms & Conditions — a plain self-contained page (no external resources).
const TERMS_CSP = "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'";
const termsHtml = fs.readFileSync(path.join(__dirname, 'pages/terms.html'), 'utf8');
app.get(['/terms', '/terms.html', '/terms-and-conditions'], (req, res) => {
  res.setHeader('Content-Security-Policy', TERMS_CSP);
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('html').send(termsHtml);
});
// The host guide: step-by-step setup and the host FAQ (public, linked from the
// host page, the site footer and the host app's Menu).
const hostGuideHtml = fs.readFileSync(path.join(__dirname, 'pages/host-guide.html'), 'utf8');
app.get(['/host/guide', '/host-guide', '/host/faq'], (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'");
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('html').send(hostGuideHtml);
});
// "Why host with SimonStays": the sales page for owners, linked from the guest site.
const hostPitchHtml = fs.readFileSync(path.join(__dirname, 'pages/host.html'), 'utf8');
app.get(['/host', '/why-host', '/become-a-host'], (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'");
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('html').send(hostPitchHtml);
});
// "The AI concierge for hosts": the page that leads with Jeeves and the AI team, for
// Google and for host marketing (linked from the guest site footer and the host page).
const conciergeHtml = fs.readFileSync(path.join(__dirname, 'pages/concierge.html'), 'utf8');
app.get(['/concierge', '/ai-concierge', '/smart-concierge'], (req, res) => {
  if (req.path !== '/concierge') return res.redirect(301, '/concierge');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'");
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('html').send(conciergeHtml);
});
// A custom invoice from a conversation: guests open it from the message or email and pay.
const offerInvoiceHtml = fs.readFileSync(path.join(__dirname, 'pages/invoice.html'), 'utf8');
app.get('/invoice/:token', (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'");
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.type('html').send(offerInvoiceHtml);
});
// A property's shared documents, reached from a link a host sends their guests.
const documentsHtml = fs.readFileSync(path.join(__dirname, 'pages/documents.html'), 'utf8');
app.get('/documents/:propertyId/:sig', (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'");
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.type('html').send(documentsHtml);
});
// Where a guest uploads their proof of EFT payment, linked from their invoice.
const proofHtml = fs.readFileSync(path.join(__dirname, 'pages/proof.html'), 'utf8');
app.get('/proof/:bookingId', (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.type('html').send(proofHtml);
});
// A guest's conversation, opened from the private link in their email.
const threadHtml = fs.readFileSync(path.join(__dirname, 'pages/thread.html'), 'utf8');
app.get('/thread/:token', (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.type('html').send(threadHtml);
});
// Where a guest rates their stay, from the link in their invitation.
const rateHtml = fs.readFileSync(path.join(__dirname, 'pages/rate.html'), 'utf8');
app.get('/rate/:token', (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.type('html').send(rateHtml);
});
// Where a guest agrees (or not) to a reduced deposit refund, from their message.
const depositHtml = fs.readFileSync(path.join(__dirname, 'pages/deposit.html'), 'utf8');
app.get('/deposit/:token', (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.type('html').send(depositHtml);
});
// A guest's statement of account (deposit less repairs), from the host's link.
const statementHtml = fs.readFileSync(path.join(__dirname, 'pages/statement.html'), 'utf8');
app.get('/statement/:token', (req, res) => {
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Robots-Tag', 'noindex');
  res.type('html').send(statementHtml);
});
// Privacy Policy — same plain self-contained style as the terms page.
const privacyHtml = fs.readFileSync(path.join(__dirname, 'pages/privacy.html'), 'utf8');
app.get(['/privacy', '/privacy.html', '/privacy-policy'], (req, res) => {
  res.setHeader('Content-Security-Policy', TERMS_CSP);
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('html').send(privacyHtml);
});

// Travelling: the guest site. Every screen has an address of its own; the page
// opens the matching screen from the path (/trips/:id, /stays/:unitId, …).
app.get(['/', '/stay', '/book', '/guestbook', '/jeeves', '/township', '/township/:listingId', '/sells', '/sells/:saleId', '/stays/:propertyId', '/stays/:propertyId/:unitId', '/trips', '/trips/:bookingId', '/messages'], async (req, res) => {
  res.setHeader('Content-Security-Policy', STAY_CSP);
  res.setHeader('Cache-Control', 'no-cache, must-revalidate'); // always serve the latest shopfront (map tiles, checkout, etc.)
  // Its own title, description, link preview and plain text for search engines and
  // shared links (utils/seo). Any trouble and the plain page goes out.
  let page = { html: stayHtml, status: 200 };
  try { page = await seo.shopPage(stayHtml, { path: req.path, ...req.params }); } catch (e) { console.error('[seo] page failed', e.message); }
  res.status(page.status).type('html').send(page.html);
});
// A page for each suburb we have places in, for people searching by area.
app.get('/areas/:area', async (req, res) => {
  const html = await seo.areaPage(req.params.area).catch((e) => { console.error('[seo] area failed', e.message); return null; });
  if (!html) return res.redirect(302, '/');
  res.setHeader('Content-Security-Policy', TERMS_CSP);
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('html').send(html);
});

app.use('/auth', require('./routes/auth'));
app.use('/admin/traffic', require('./routes/adminTraffic'));
app.use('/admin/bubbles', require('./routes/adminBubbles'));
app.use('/admin/township', require('./routes/township').admin);
app.use('/host-township', require('./routes/township').host); // not /township: that's the public page
app.use('/admin', require('./routes/admin'));
app.use('/account', require('./routes/account'));
app.use('/email', require('./routes/email'));
app.use('/biller', require('./routes/biller'));
app.use('/invoices', require('./routes/invoices'));
app.use('/forms', require('./routes/forms'));
app.use('/cleaners', require('./routes/cleaners'));
app.use('/providers', require('./routes/providers'));
app.use('/guests', require('./routes/guests'));
app.use('/messages', require('./routes/messages'));
app.use('/ratings', require('./routes/ratings'));
app.use('/documents', require('./routes/documents').hostRouter);
app.use('/teach', require('./routes/teach'));
app.use('/host-agent', require('./routes/hostAgent'));
app.use('/smartlocks', require('./routes/smartlocks'));
app.use('/groups', require('./routes/groups'));
app.use('/bubbles', require('./routes/bubbles')); // pricing bubbles (host)
app.use('/statements', require('./routes/statements')); // statements of account (deposit less repairs)
app.use('/onboarding', require('./routes/onboarding')); // a new host's Getting started checklist
app.use(require('./routes/setupAgent')); // Buzzy, the setup guide, and the local sources a host approves
app.use('/traffic', require('./routes/hostTraffic')); // a host's own listing traffic
app.use('/properties', require('./routes/properties'));
app.use('/units', require('./routes/units'));
app.use('/market', require('./routes/market'));
// channels + bookings routers mount their own /units/:unitId/... and top-level paths
app.use('/', require('./routes/channels'));
app.use('/', require('./routes/bookings'));

// central error handler
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'server_error', message: err.message });
});

const PORT = process.env.PORT || 4000;

// Only start the HTTP server + scheduler when run directly (not when required by tests).
if (require.main === module) {
  app.listen(PORT, () => console.log(`StaySync API on :${PORT}`));

  // One-time, idempotent form clean-up: photos required only in room sections,
  // plus an optional "guest left behind" photo in the Guests section.
  require('./utils/formMigrations').normaliseCleanForms().catch((e) => console.error('[forms] migration failed', e.message));
  require('./utils/formMigrations').seedServiceProviders().catch((e) => console.error('[providers] seed failed', e.message));
  require('./utils/formMigrations').seedCleanRates().catch((e) => console.error('[cleanrate] seed failed', e.message));
  // Lift guest email/phone out of old website bookings' comments so guests can
  // see their previous trips, and link them to any registered accounts.
  require('./utils/guestBackfill').backfillGuestContacts().catch((e) => console.error('[guestBackfill] failed', e.message));
  require('./utils/guestBackfill').backfillSplitFees().catch((e) => console.error('[splitFees] failed', e.message));

  const expr = process.env.SYNC_CRON || '*/30 * * * *';
  if (cron.validate(expr)) {
    cron.schedule(expr, async () => {
      try {
        const results = await syncAll();
        console.log(`[sync] ${results.length} unit(s) synced`);
        await require('./utils/floatingAllocate').run(); // a floating booking down to its pool's last unit
      } catch (e) { console.error('[sync] failed', e.message); }
    });
    console.log(`Channel sync scheduled: ${expr}`);
  }
  // Floating bookings whose pool is down to one free unit (also after each sync above).
  cron.schedule('7,22,37,52 * * * *', () => require('./utils/floatingAllocate').run());

  // Guest-name mail polling. Auto-enabled on Render (which sets RENDER=true) so
  // names fill in hands-free; also honours an explicit ENABLE_MAIL_CRON=true. It
  // stays OFF on local dev by default so a dev box doesn't consume the shared
  // Zoho mailbox. The poller looks back over recent mail and is idempotent, so
  // more than one environment polling is harmless. Requires the ZOHO_IMAP_* creds.
  const mailPoller = require('./utils/mailPoller');
  const pollExpr = process.env.ZOHO_POLL_CRON || '*/5 * * * *';
  const wantMailCron = process.env.ENABLE_MAIL_CRON === 'true' || !!process.env.RENDER;
  if (wantMailCron && mailPoller.enabled() && cron.validate(pollExpr)) {
    cron.schedule(pollExpr, async () => {
      try { const s = await mailPoller.pollOnce(); if (s.processed) console.log('[mail]', JSON.stringify(s)); }
      catch (e) { console.error('[mail] failed', e.message); }
    });
    console.log(`Zoho mail poll scheduled: ${pollExpr} (${mailPoller.config().folder})`);
  } else if (wantMailCron && !mailPoller.enabled()) {
    console.warn('[mailPoller] NOT scheduled — ZOHO_IMAP_USER / ZOHO_IMAP_PASSWORD are not set, so guest-name polling is disabled. Set them in this service\'s Environment.');
  }

  // Competitor market probe (the "building fill" gauge). Reads other operators'
  // live booking engines once a day to track their availability + prices. Off by
  // default; enable by setting MARKET_CRON (e.g. "20 3 * * *"). No-ops when no
  // active SiteMinder-TBB competitors are registered, so it's safe to leave on.
  const marketProbe = require('./utils/marketProbe');
  const marketExpr = process.env.MARKET_CRON;
  if (marketExpr && cron.validate(marketExpr)) {
    cron.schedule(marketExpr, async () => {
      try {
        const results = await marketProbe.probeAll();
        const rows = results.reduce((n, r) => n + (r.rows || 0), 0);
        if (results.length) console.log(`[market] probed ${results.length} competitor(s), ${rows} row(s)`);
      } catch (e) { console.error('[market] probe run failed', e.message); }
    });
    console.log(`Market probe scheduled: ${marketExpr}`);
  }

  // Receipt retry sweep: a clean whose till slips weren't read (AI call failed,
  // or the server restarted mid-read) is re-read automatically, so expenses fill
  // in without anyone pressing "Re-analyse". Runs shortly after boot (picks up a
  // just-fixed ANTHROPIC_API_KEY) and then hourly; override with PURCHASE_RETRY_CRON.
  const purchases = require('./utils/purchaseAnalyzer');
  const runPurchaseRetry = async () => {
    try { const s = await purchases.retryFailedPurchases(); if (s.retried) console.log('[purchase-retry]', JSON.stringify(s)); }
    catch (e) { console.error('[purchase-retry] failed', e.message); }
  };
  setTimeout(runPurchaseRetry, 60 * 1000);
  const retryExpr = process.env.PURCHASE_RETRY_CRON || '17 * * * *';
  if (cron.validate(retryExpr)) cron.schedule(retryExpr, runPurchaseRetry);

  // Paygate: confirm the PAYGATE_ID + PAYGATE_KEY pair works (result in the logs).
  require('./utils/paygate').selfTest(process.env.PAYMENT_BASE_URL).catch(() => {});
  // ...and that the PayHost password (card refunds) works, without moving money.
  require('./utils/paygate').payhostSelfTest().catch((e) => console.error('[paygate] PayHost self-test error', e.message));
  // Hourly: cancel website card bookings whose payment was never completed (24h).
  const expireHolds = () => require('./utils/payments').expireAbandoned()
    .then((n) => { if (n) console.log(`[payments] auto-cancelled ${n} unpaid card booking(s)`); })
    .catch((e) => console.error('[payments] expire failed', e.message));
  setTimeout(expireHolds, 90 * 1000);
  cron.schedule('41 * * * *', expireHolds);

  // Daily 08:00: Township Stays paid months — remind the host (email + WhatsApp)
  // 3 days before and in the last day of a listing's paid time. Nothing is charged.
  cron.schedule('0 8 * * *', async () => {
    try { console.log('[township] daily', JSON.stringify(await require('./utils/township').runDaily())); }
    catch (e) { console.error('[township] daily failed', e.message); }
  }, { timezone: 'Africa/Johannesburg' });

  // Joburg Water's daily notice: hourly 06:20-21:20 SAST, and 2 minutes after start-up.
  // Only a new notice is read (utils/joburgWater.js); matches become notes for Jeeves.
  const waterCheck = async () => {
    try { const r = await require('./utils/joburgWater').run(); if (!r.skipped || r.skipped === 'stale_notice') console.log('[joburg-water]', JSON.stringify(r)); }
    catch (e) { console.error('[joburg-water] check failed', e.message); }
  };
  setTimeout(waterCheck, 120 * 1000);
  cron.schedule('20 6-21 * * *', waterCheck, { timezone: 'Africa/Johannesburg' });
  // EskomSePush (esp.info): power and water outages by suburb, hourly 06:40-21:40 (utils/espOutages.js).
  const espCheck = async () => {
    try { const r = await require('./utils/espOutages').run(); if (!r.skipped || r.skipped === 'no_located_properties') console.log('[esp]', JSON.stringify(r)); }
    catch (e) { console.error('[esp] check failed', e.message); }
  };
  setTimeout(espCheck, 180 * 1000);
  cron.schedule('40 6-21 * * *', espCheck, { timezone: 'Africa/Johannesburg' });
  // Notices forwarded to notices@simonstays.co.za (Zoho Inbox/Notices): estate, building,
  // utility and Wi-Fi emails, hourly 06:50-22:50 (utils/mailNotices.js).
  const noticeCheck = async () => {
    try { const r = await require('./utils/mailNotices').run(); if (!r.skipped || r.skipped === 'no_folder') console.log('[notices]', JSON.stringify(r)); }
    catch (e) { console.error('[notices] check failed', e.message); }
  };
  setTimeout(noticeCheck, 240 * 1000);
  cron.schedule('50 6-22 * * *', noticeCheck, { timezone: 'Africa/Johannesburg' });

  // Dario's daily briefing to the founder, by email at 07:00 SAST. Every 10 minutes
  // until noon, so a restart or a failed send only delays it; sent once a day.
  cron.schedule('*/10 7-11 * * *', async () => {
    try { const r = await require('./utils/nikki').runDaily(); if (!r.skipped) console.log('[nikki]', JSON.stringify(r)); }
    catch (e) { console.error('[nikki] briefing failed', e.message); }
  }, { timezone: 'Africa/Johannesburg' });

  // Scheduled guest messages ("2 days before check-in at 10:00", …). Checks every
  // 5 minutes; each schedule sends once per booking. Override with MESSAGE_CRON.
  const messaging = require('./utils/messaging');
  const messageExpr = process.env.MESSAGE_CRON || '*/5 * * * *';
  if (cron.validate(messageExpr)) {
    cron.schedule(messageExpr, async () => {
      try { const s = await messaging.runSchedules(); if (s.sent || s.failed) console.log('[messages]', JSON.stringify(s)); }
      catch (e) { console.error('[messages] schedule run failed', e.message); }
    });
    console.log(`Scheduled guest messages: ${messageExpr}`);
  }

  // Invite guests to rate their stay, from 10:00 SAST the day after checkout.
  cron.schedule('13,43 * * * *', async () => {
    try { const r = await require('./utils/ratings').runRatingInvites(); if (r.sent) console.log('[ratings] invited', r.sent); }
    catch (e) { console.error('[ratings] invite run failed', e.message); }
  });

  // The building's security guard is WhatsApped before each guest arrives
  // (default 2 hours before the expected arrival). Checked every 5 minutes.
  const securityNotices = require('./utils/securityNotices');
  cron.schedule('*/5 * * * *', async () => {
    try {
      const s = await securityNotices.run();
      if (s.sent || s.failed) console.log('[security-notice]', JSON.stringify(s));
    } catch (e) { console.error('[security-notice] failed', e.message); }
  });

  // Night-before checkout reminders to the cleaner (WhatsApp), 19:00 SAST daily.
  // Auto-on where Twilio WhatsApp creds are set; override the time with
  // CHECKOUT_REMINDER_CRON. Dormant (no send) when creds are missing.
  const checkoutReminders = require('./utils/checkoutReminders');
  const remindExpr = process.env.CHECKOUT_REMINDER_CRON || '0 19 * * *';
  if (checkoutReminders.enabled() && cron.validate(remindExpr)) {
    cron.schedule(remindExpr, async () => {
      try {
        const s = await checkoutReminders.runDaily();
        console.log('[checkout-reminder]', JSON.stringify(s));
      } catch (e) { console.error('[checkout-reminder] failed', e.message); }
    }, { timezone: 'Africa/Johannesburg' });
    console.log(`Checkout cleaner reminders scheduled: ${remindExpr} (Africa/Johannesburg)`);
    // 06:30: a summary to each cleaner whose cleans changed since the 19:00 reminder
    // (only if something changed). Override with CLEANER_CHANGES_CRON.
    const morningExpr = process.env.CLEANER_CHANGES_CRON || '30 6 * * *';
    if (cron.validate(morningExpr)) {
      cron.schedule(morningExpr, async () => {
        try {
          const s = await checkoutReminders.runMorning();
          console.log('[cleaner-changes]', JSON.stringify(s));
        } catch (e) { console.error('[cleaner-changes] failed', e.message); }
      }, { timezone: 'Africa/Johannesburg' });
      console.log(`Cleaner change summaries scheduled: ${morningExpr} (Africa/Johannesburg)`);
    }
    // Catch-up: if the server was asleep or restarting at 19:00 or 06:30, the run is
    // done when it next wakes (at start-up, then every 10 minutes).
    setTimeout(() => checkoutReminders.catchUp().then((s) => { if (s.evening || s.morning) console.log('[cleaner-catchup]', JSON.stringify(s)); }).catch((e) => console.error('[cleaner-catchup] failed', e.message)), 30000);
    cron.schedule('*/10 * * * *', async () => {
      try {
        const s = await checkoutReminders.catchUp();
        if (s.evening || s.morning) console.log('[cleaner-catchup]', JSON.stringify(s));
      } catch (e) { console.error('[cleaner-catchup] failed', e.message); }
    }, { timezone: 'Africa/Johannesburg' });
    // Every 2 minutes, 06:00-21:58: a cleaner allocated a clean after she was told
    // about her day (after 06:30 for today, after 19:00 for tomorrow) gets its
    // reminder, with her report link, straight away.
    cron.schedule('*/2 6-21 * * *', async () => {
      try {
        const s = await checkoutReminders.runInstant();
        if (s.sent) console.log('[cleaner-instant]', JSON.stringify(s));
      } catch (e) { console.error('[cleaner-instant] failed', e.message); }
    }, { timezone: 'Africa/Johannesburg' });
    // Every 5 minutes, 06:00-17:55: cleaners 15 min late without "I've arrived" are
    // asked if all is well; at 30 min the host is told.
    cron.schedule('*/5 6-17 * * *', async () => {
      try {
        const s = await checkoutReminders.runLateChecks();
        if (s.nudged || s.alerted) console.log('[cleaner-late]', JSON.stringify(s));
      } catch (e) { console.error('[cleaner-late] failed', e.message); }
    }, { timezone: 'Africa/Johannesburg' });
  } else if (!checkoutReminders.enabled()) {
    console.warn('[checkout-reminder] NOT scheduled — set TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_WHATSAPP_FROM to enable WhatsApp reminders.');
  }
}

module.exports = app;
