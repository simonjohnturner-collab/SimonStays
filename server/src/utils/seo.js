// What search engines need from the guest site: robots.txt, a sitemap, a real title,
// description and address for every page, and the listings as plain text and links in
// the page itself (the shop front draws them with JavaScript, which crawlers read late
// or not at all). Visitors see the same text, under the page. Nothing private: only
// what /public/properties already shows.
const prisma = require('../lib/prisma');

const SITE = () => (process.env.SHOPFRONT_URL || 'https://simonstays.co.za').trim().replace(/\/$/, '');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : t; };
const rand = (c) => 'R' + String(Math.round(c / 100)).replace(/\B(?=(\d{3})+$)/g, ' ');
const fromNightlyCents = (g) => { const v = g ? [g.firstNightCents, g.additionalNightCents].filter((x) => x != null) : []; return v.length ? Math.min(...v) : null; };
const slug = (s) => String(s).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const ld = (o) => `<script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`;
// The suburb, when the listing's address is just that ("Sandton"); never a street address.
const areaOf = (p) => { const a = String(p.address || '').split(',')[0].trim(); return a && a.length <= 40 && !/\d/.test(a) ? a : null; };
const list = (xs) => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// Every bookable unit, de-duplicated as the shop front does. Kept for 10 minutes.
let cache = null;
async function stays() {
  if (cache && Date.now() - cache.at < 600e3) return cache.rows;
  const props = await prisma.property.findMany({
    where: { kind: 'stay' }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    include: { photos: { orderBy: { sort: 'asc' }, select: { id: true } }, units: { include: { pricingGroup: true, photos: { orderBy: { sort: 'asc' }, select: { id: true } } } } },
  });
  const best = new Map();
  for (const p of props) for (const u of p.units) {
    if (!(u.pricingGroupId || u.photos.length)) continue;
    const k = `${p.id}|${u.name || ''}`, prev = best.get(k);
    const ids = [...(prev ? prev.ids : []), u.id]; // duplicate records of one unit share its page
    best.set(k, !prev || u.photos.length > prev.u.photos.length ? { p, u, ids } : { ...prev, ids });
  }
  // A listing with no address takes the suburb of one of our own listings within 400 m.
  const pinned = props.filter((p) => areaOf(p) && p.latitude != null && p.longitude != null);
  const metres = (a, b) => Math.hypot((a.latitude - b.latitude) * 111320, (a.longitude - b.longitude) * 111320 * Math.cos(a.latitude * Math.PI / 180));
  const nearArea = (p) => {
    if (String(p.address || '').trim() || p.latitude == null || p.longitude == null) return null;
    const [q] = pinned.map((x) => ({ x, m: metres(p, x) })).filter((y) => y.m <= 400).sort((a, b) => a.m - b.m);
    return q ? areaOf(q.x) : null;
  };
  const rows = [...best.values()].map(({ p, u, ids }) => {
    const whole = !u.name || /^main$/i.test(u.name.trim()); // the property is let as one place
    const type = whole ? 'home' : 'apartment', kind = u.bedrooms ? `${u.bedrooms}-bedroom ${type}` : whole ? 'Home' : 'Apartment';
    const area = areaOf(p) || nearArea(p), pn = p.name.replace(/\s+/g, ' ').trim();
    const name = whole || pn.toLowerCase().includes(u.name.trim().toLowerCase()) && /[a-z]/i.test(u.name) ? pn : `${pn}, ${/^unit\b/i.test(u.name) ? '' : 'Unit '}${u.name.trim()}`;
    return { p, u, ids, area, name, whole, kind, title: `${kind}${area ? ` in ${area}` : ''}: ${name}`, path: `/stays/${encodeURIComponent(p.id)}/${encodeURIComponent(u.id)}`, from: fromNightlyCents(u.pricingGroup), photos: [...u.photos, ...p.photos] };
  });
  cache = { at: Date.now(), rows };
  return rows;
}
const areasOf = (rows) => [...new Map(rows.filter((r) => r.area).map((r) => [slug(r.area), r.area])).entries()].map(([s, name]) => ({ slug: s, name, rows: rows.filter((r) => r.area && slug(r.area) === s) }));

function robots() {
  return `User-agent: *\nAllow: /\n\nSitemap: ${SITE()}/sitemap.xml\n`;
}
async function sitemap() {
  const rows = await stays();
  const town = await prisma.property.findMany({ where: { kind: 'township', tsHidden: false }, select: { id: true } });
  const urls = ['/', ...areasOf(rows).map((a) => `/areas/${a.slug}`), ...rows.map((r) => r.path), ...(town.length ? ['/township'] : []), ...town.map((t) => `/township/${encodeURIComponent(t.id)}`), '/concierge', '/host', '/host/guide', '/terms', '/privacy'];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${esc(SITE() + u)}</loc></url>`).join('\n')}\n</urlset>\n`;
}

// ---- Page heads and text ----
// Google Search Console ownership (URL-prefix property https://simonstays.co.za, HTML tag). Not a secret.
const GOOGLE_VERIFY = 'PmSiVi8vpYB-OM09N_OlJ_ub1g0VML5Lhiyw_mX7zBc';
function head({ title, desc, path, image, data = [] }) {
  const url = SITE() + path, v = String(process.env.GOOGLE_SITE_VERIFICATION || GOOGLE_VERIFY).trim();
  return [`<title>${esc(title)}</title>`, `<meta name="description" content="${esc(desc)}">`, `<link rel="canonical" href="${esc(url)}">`,
    '<meta property="og:type" content="website"><meta property="og:site_name" content="SimonStays">',
    `<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:url" content="${esc(url)}">`,
    image ? `<meta property="og:image" content="${esc(`${SITE()}/photos/${image}?w=1200`)}"><meta name="twitter:card" content="summary_large_image">` : '',
    v ? `<meta name="google-site-verification" content="${esc(v)}">` : '', ...data.map(ld)].filter(Boolean).join('\n');
}
const CSS = '<style>.seo{max-width:1120px;margin:34px auto 0;padding:0 18px;color:#374151;font-size:15px;line-height:1.55}.seo h1,.seo h2{color:#1f2430;font-size:22px;margin:0 0 8px;letter-spacing:-.3px}.seo h3{color:#1f2430;font-size:16px;margin:16px 0 4px}.seo ul{margin:6px 0;padding-left:20px}.seo li{margin:3px 0}.seo-row{display:flex;flex-wrap:wrap;align-items:baseline;gap:6px 16px;font-size:14px;color:#6b7280}.seo-row h1,.seo-row h2{font-size:14px;font-weight:600;color:#6b7280;margin:0;letter-spacing:0}.seo-row a{color:#1a7a3a}.seo details{font-size:14px}.seo summary{cursor:pointer;color:#1a7a3a;list-style:none;display:inline}.seo summary::-webkit-details-marker{display:none}.seo summary::after{content:" \25BE"}.seo details[open] summary::after{content:" \25B4"}.seo details[open]{flex-basis:100%}.seo-more{margin-top:8px;color:#374151}.seo-more h2{font-size:15px;color:#1f2430;margin:12px 0 4px}</style>';
// Moving around inside the page: this text belongs to the address it was opened at.
const FOLLOW = "<script>(function(){var s=document.querySelector('.seo'),h=location.pathname,p=history.pushState;function f(){s.hidden=location.pathname!==h;}history.pushState=function(){p.apply(history,arguments);f();};addEventListener('popstate',f);})();</script>";
const facts = (r) => [r.u.capacity && `sleeps ${r.u.capacity}`, r.u.bathrooms && `${r.u.bathrooms} bathroom${r.u.bathrooms === 1 ? '' : 's'}`, r.from && `from ${rand(r.from)} a night`].filter(Boolean).join(', ');
const link = (r) => `<li><a href="${esc(r.path)}">${esc(r.title)}</a>${facts(r) ? ` (${esc(facts(r))})` : ''}</li>`;

function homeOf(rows) {
  const areas = areasOf(rows), where = areas.length ? list(areas.slice(0, 3).map((a) => a.name)) : 'Johannesburg';
  const title = `Short-stay apartments in ${where} | SimonStays`;
  const desc = clip(`Book self-catering apartments in ${where} directly with the host. Live availability, the full price upfront, and a concierge to help day and night.`, 158);
  const data = [
    { '@context': 'https://schema.org', '@type': 'WebSite', name: 'SimonStays', alternateName: 'Simon Stays', url: `${SITE()}/` },
    { '@context': 'https://schema.org', '@type': 'Organization', name: 'SimonStays', url: `${SITE()}/`, logo: `${SITE()}/favicon.svg`, email: 'support@simonstays.co.za' },
  ];
  const other = rows.filter((r) => !r.area);
  // One tidy line: the heading, a link per suburb, and every listing folded away under
  // "All places" (search engines still read folded text and follow its links).
  const body = `${CSS}<section class="seo"><div class="seo-row"><h1>Short-stay apartments in ${esc(where)}</h1>`
    + areas.map((a) => `<a href="/areas/${a.slug}">Stays in ${esc(a.name)}</a>`).join('')
    + `<details><summary>All places</summary><div class="seo-more"><p>SimonStays has self-catering apartments for a night, a week or longer, booked directly with the host. Every listing shows live availability and the full price before you pay.</p>`
    + areas.map((a) => `<h2><a href="/areas/${a.slug}">Places to stay in ${esc(a.name)}</a></h2><ul>${a.rows.map(link).join('')}</ul>`).join('')
    + (other.length ? `<h2>More places to stay</h2><ul>${other.map(link).join('')}</ul>` : '') + '</div></details></div></section>';
  return { head: head({ title, desc, path: '/', image: rows[0] && rows[0].photos[0] && rows[0].photos[0].id, data }), body };
}

function crumbs(items) {
  return { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: items.map(([name, path], i) => ({ '@type': 'ListItem', position: i + 1, name, item: SITE() + path })) };
}
function stayOf(rows, propertyId, unitId) {
  const own = rows.filter((r) => r.p.id === propertyId);
  const r = own.find((x) => x.ids.includes(unitId)) || own[0];
  if (!r) return null;
  const { p, u } = r;
  const text = [u.description, p.description].filter((x, i, a) => x && a.indexOf(x) === i);
  const desc = clip(`${[r.kind + (r.area ? ` in ${r.area}` : ''), facts(r)].filter(Boolean).join(', ')}. ${text[0] || 'Book directly with the host on SimonStays.'}`, 158);
  const amen = [['Check-in from', u.checkInTime], ['Check-out by', u.checkOutTime], ['Backup power', u.backupPower], ['Backup water', u.backupWater], ['Security', u.security], ['Parking', u.parkingNotes], ['Getting to the unit', u.access], ['Wi-Fi', u.wifiName ? 'Yes' : null]].filter(([, v]) => v);
  const near = rows.filter((x) => x !== r && (x.p.id === p.id || (r.area && x.area === r.area))).slice(0, 8);
  const data = [
    { '@context': 'https://schema.org', '@type': r.whole ? 'House' : 'Apartment', name: r.name, url: SITE() + r.path, description: clip(text[0] || desc, 1000),
      image: r.photos.slice(0, 8).map((x) => `${SITE()}/photos/${x.id}?w=1200`), ...(u.bedrooms ? { numberOfBedrooms: u.bedrooms } : {}), ...(u.bathrooms ? { numberOfBathroomsTotal: u.bathrooms } : {}),
      ...(u.capacity ? { occupancy: { '@type': 'QuantitativeValue', maxValue: u.capacity } } : {}),
      ...(r.area ? { address: { '@type': 'PostalAddress', addressLocality: r.area, addressCountry: 'ZA' } } : {}) },
    crumbs([['SimonStays', '/'], ...(r.area ? [[r.area, `/areas/${slug(r.area)}`]] : []), [r.name, r.path]]),
  ];
  // The heading on one line, the rest folded away under "About this stay".
  const body = `${CSS}<section class="seo"><div class="seo-row"><h1>${esc(r.title)}</h1>${r.area ? `<a href="/areas/${slug(r.area)}">More stays in ${esc(r.area)}</a>` : ''}<details><summary>About this stay</summary><div class="seo-more"><p>${esc(facts(r))}</p>${text.map((t) => `<p>${esc(t).replace(/\n+/g, '<br>')}</p>`).join('')}`
    + (amen.length ? `<ul>${amen.map(([k, v]) => `<li>${esc(k)}: ${esc(v)}</li>`).join('')}</ul>` : '')
    + (near.length ? `<h2>More places to stay${r.area ? ` in ${esc(r.area)}` : ''}</h2><ul>${near.map(link).join('')}</ul>` : '') + '</div></details></div></section>';
  return { head: head({ title: `${r.title} | SimonStays`, desc, path: r.path, image: r.photos[0] && r.photos[0].id, data }), body };
}

// The shop front page for an address, with that page's own head and text. status 404
// for a stay that no longer exists, so search engines drop it.
async function shopPage(html, { path, propertyId, unitId }) {
  const rows = await stays();
  const s = propertyId ? stayOf(rows, String(propertyId), unitId && String(unitId)) : ['/', '/stay', '/book'].includes(path) ? homeOf(rows) : null;
  if (!s && path.startsWith('/township')) {
    const id = path.split('/')[2], t = id && await prisma.property.findFirst({ where: { id: decodeURIComponent(id), kind: 'township', tsHidden: false }, select: { id: true, name: true, areaName: true } });
    if (id && !t) return { html, status: 404 };
    const title = t ? `${t.name}${t.areaName ? `, ${t.areaName}` : ''} | SimonStays Township Stays` : 'Township Stays: rooms and homes to rent by the week or month | SimonStays';
    const desc = 'Rooms and homes to rent by the week or the month, straight from the owner.';
    return { status: 200, html: html.replace(/<title>[^<]*<\/title>/, () => head({ title, desc, path: t ? `/township/${encodeURIComponent(t.id)}` : '/township' })) };
  }
  if (!s && path.startsWith('/sells')) {
    const title = 'SimonSells: short-stay apartments for sale, with expected monthly rental | SimonStays';
    const desc = 'Buy a short-stay apartment that already earns. See the asking price and the expected monthly rental.';
    return { status: 200, html: html.replace(/<title>[^<]*<\/title>/, () => head({ title, desc, path: '/sells' })) };
  }
  if (!s) return { html, status: propertyId && !(await prisma.property.count({ where: { id: String(propertyId) } })) ? 404 : 200 };
  return { status: 200, html: html.replace(/<title>[^<]*<\/title>/, () => s.head).replace('<footer class="site-foot">', () => `${s.body}${FOLLOW}\n<footer class="site-foot">`) };
}

// A page for each suburb: "Short-stay apartments in Sandton".
async function areaPage(want) {
  const all = areasOf(await stays()), a = all.find((x) => x.slug === want);
  if (!a) return null;
  const froms = a.rows.map((r) => r.from).filter(Boolean), cheapest = froms.length ? Math.min(...froms) : null;
  const n = a.rows.length, title = `Short-stay apartments in ${a.name} | SimonStays`;
  const perks = [['backup power', 'backupPower'], ['backup water', 'backupWater'], ['parking', 'parkingNotes']].filter(([, k]) => a.rows.some((r) => r.u[k] && !/^\s*(no|none|n\/a)\b/i.test(r.u[k]))).map(([w]) => w);
  const intro = `${n} self-catering apartment${n === 1 ? '' : 's'} in ${a.name}${cheapest ? `, from ${rand(cheapest)} a night` : ''}. Book directly with the host.${perks.length ? ` Some have ${list(perks)}.` : ''}`;
  const card = (r) => `<a class="c" href="${esc(r.path)}">${r.photos[0] ? `<img src="/photos/${esc(r.photos[0].id)}?w=640" alt="${esc(r.title)}" loading="lazy">` : ''}<div><b>${esc(r.name)}</b><span>${esc([r.kind, r.u.capacity && `sleeps ${r.u.capacity}`].filter(Boolean).join(' · '))}</span>${r.u.description || r.p.description ? `<p>${esc(clip(r.u.description || r.p.description, 170))}</p>` : ''}${r.from ? `<em>From ${rand(r.from)} a night</em>` : ''}</div></a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="/favicon.svg">
${head({ title, desc: clip(intro, 158), path: `/areas/${a.slug}`, image: a.rows[0].photos[0] && a.rows[0].photos[0].id, data: [crumbs([['SimonStays', '/'], [a.name, `/areas/${a.slug}`]])] })}
<style>body{margin:0;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1f2430;background:#f7f8fa;line-height:1.5}a{color:#1a7a3a;text-decoration:none}header,main,footer{max-width:1120px;margin:0 auto;padding:16px 18px}header a{font-weight:800;font-size:22px}header span{color:#1f2430}h1{font-size:28px;margin:8px 0;letter-spacing:-.4px}.g{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px;margin:20px 0}.c{background:#fff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;color:#1f2430}.c img{width:100%;height:180px;object-fit:cover;display:block}.c div{padding:12px 14px}.c b,.c span,.c em{display:block}.c span{color:#6b7280;font-size:14px}.c p{font-size:14px;margin:6px 0}.c em{font-style:normal;font-weight:700}.b{display:inline-block;background:#1a7a3a;color:#fff;font-weight:700;padding:12px 18px;border-radius:12px}footer{color:#6b7280;font-size:14px}footer a{margin-right:14px}</style></head>
<body><header><a href="/">Simon<span>Stays</span></a></header><main><h1>Short-stay apartments in ${esc(a.name)}</h1><p>${esc(intro)}</p><div class="g">${a.rows.map(card).join('')}</div><a class="b" href="/">Check your dates</a></main>
<footer>${all.filter((x) => x !== a).map((x) => `<a href="/areas/${x.slug}">Stays in ${esc(x.name)}</a>`).join('')}<a href="/host">Become a host</a><a href="/privacy">Privacy</a></footer></body></html>`;
}

// Pages about one person's booking, or for staff, must never show up in a search.
const PRIVATE = /^\/(trips|messages|guestbook|jeeves|thread|invoice|rate|deposit|statement|proof|team|clean|report|repair|documents|referral|fix|hosting|invite|admin)(\/|$)/;
function noindex(req, res, next) {
  if (PRIVATE.test(req.path)) res.setHeader('X-Robots-Tag', 'noindex');
  next();
}

module.exports = { robots, sitemap, shopPage, areaPage, noindex, areaOf, clearCache: () => { cache = null; } };
