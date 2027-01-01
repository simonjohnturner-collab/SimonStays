// Buzzy, the setup guide for new hosts: a chat that walks them through getting their
// listing live and saves each answer as they go (their own account only). Works from
// the same steps as "Getting started" (utils/setupSteps), one question at a time, and
// proposes the local sources (utils/localSources) for the host to approve.
// Photos, bank details and guest messages are done on their own pages: Buzzy sends
// the host there. Each save is returned so the chat shows it with a link to check it.
const prisma = require('../lib/prisma');
const claude = require('./claude');

const clip = (s, n) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n);
const cents = (r) => { const n = Number(String(r || '').replace(/[^\d.]/g, '')); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null; };
const int = (s) => { const n = parseInt(String(s || '').replace(/[^\d]/g, ''), 10); return Number.isFinite(n) && n > 0 ? n : null; };
const time = (s) => { const m = String(s || '').match(/^(\d{1,2})[:h.](\d{2})$/); return m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, '0')}:${m[2]}` : null; };
const UA = 'SimonStays host setup (+https://simonstays.co.za)';

// ---- what's set up ----
async function status(hostId) {
  const [st, host, props, cleaners, groups] = await Promise.all([
    require('./setupSteps').steps(hostId),
    prisma.host.findUnique({ where: { id: hostId }, select: { name: true, contactPhone: true, email: true } }),
    prisma.property.findMany({
      where: { hostId, kind: 'stay' }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      select: { id: true, name: true, address: true, latitude: true, description: true, houseRules: true, defaultCleaner: true, cleanRateCents: true, checkInTime: true, checkOutTime: true, backupPower: true, backupWater: true, localSources: true,
        _count: { select: { photos: true } },
        units: { select: { id: true, name: true, capacity: true, bedrooms: true, bathrooms: true, wifiName: true, accessMethod: true, minNights: true, pricingGroup: { select: { name: true } }, channels: { select: { type: true, importUrl: true } }, _count: { select: { photos: true } } } } },
    }),
    prisma.serviceProvider.findMany({ where: { hostId, role: 'Cleaner' }, select: { name: true, phone: true } }),
    prisma.pricingGroup.findMany({ where: { hostId }, select: { id: true, name: true, firstNightCents: true, cleaningCents: true, breakageDepositCents: true } }),
  ]);
  return {
    host: { name: host && host.name, phone: host && host.contactPhone ? 'set' : 'missing' },
    steps: st.steps.map((s) => ({ key: s.key, title: s.title, done: s.done, optional: !!s.optional, page: s.to })),
    all_required_done: st.done,
    properties: props.map((p) => ({
      id: p.id, name: p.name, address: p.address || null, pin: p.latitude != null, description_chars: (p.description || '').trim().length,
      house_rules: !!(p.houseRules || '').trim(), default_cleaner: p.defaultCleaner || null, clean_rate: p.cleanRateCents != null ? `R${p.cleanRateCents / 100}` : null,
      backup_power: p.backupPower || null, backup_water: p.backupWater || null, photos: p._count.photos + p.units.reduce((n, u) => n + u._count.photos, 0),
      local_sources_approved: !!(p.localSources && p.localSources.approvedAt),
      units: p.units.map((u) => ({ id: u.id, name: u.name, sleeps: u.capacity, bedrooms: u.bedrooms, bathrooms: u.bathrooms, wifi: !!u.wifiName, access: u.accessMethod || null,
        prices: u.pricingGroup ? u.pricingGroup.name : null, calendar_linked: u.channels.some((c) => c.importUrl), min_nights: u.minNights || null })),
    })),
    cleaners: cleaners.map((c) => ({ name: c.name, phone: c.phone ? 'set' : 'missing' })),
    pricing_groups: groups.map((g) => ({ id: g.id, name: g.name, nightly: g.firstNightCents != null ? `R${g.firstNightCents / 100}` : null })),
  };
}

// ---- tools ----
const S = (d) => ({ type: 'string', description: d });
const TOOLS = [
  { name: 'setup_status', strict: true, description: 'Everything set up so far and what is missing: the Getting started steps, each property and unit, cleaners and prices. Call it first, and again whenever you need to check.', input_schema: { type: 'object', additionalProperties: false, properties: {}, required: [] } },
  { name: 'add_property', strict: true, description: 'Create a property (the building, complex or house) and its units (each place guests book: "Unit 12", or "Main" for a whole house). Give the street address if known: it drops the map pin.',
    input_schema: { type: 'object', additionalProperties: false, properties: { name: S('e.g. "The Vantage" or "Oak Cottage"'), address: S('Street, suburb, city, or ""'), unit_names: { type: 'array', items: { type: 'string' } } }, required: ['name', 'address', 'unit_names'] } },
  { name: 'add_units', strict: true, description: 'Add more units to an existing property.',
    input_schema: { type: 'object', additionalProperties: false, properties: { property_id: S('property id'), unit_names: { type: 'array', items: { type: 'string' } } }, required: ['property_id', 'unit_names'] } },
  { name: 'set_address', strict: true, description: 'Save the property\'s street address and drop the map pin there (found on OpenStreetMap). Tell the host where it landed and to nudge the pin on Listings if it\'s off.',
    input_schema: { type: 'object', additionalProperties: false, properties: { property_id: S('property id'), address: S('Street and number, suburb, city') }, required: ['property_id', 'address'] } },
  { name: 'update_property', strict: true, description: 'Save property details. "" leaves a field as it is.',
    input_schema: { type: 'object', additionalProperties: false, properties: {
      property_id: S('property id'), description: S('The listing description guests read'), house_rules: S('Smoking, parties, quiet hours, extra guests…'),
      check_in_time: S('HH:MM'), check_out_time: S('HH:MM'), backup_power: S('e.g. "Inverter runs lights, Wi-Fi and TV" or "None"'), backup_water: S('e.g. "2 500 L tank" or "None"'),
      security_guard_name: S('e.g. "Gate security"'), security_guard_phone: S('The guard\'s number, told before each arrival'), parking: S('Where guests park') },
      required: ['property_id', 'description', 'house_rules', 'check_in_time', 'check_out_time', 'backup_power', 'backup_water', 'security_guard_name', 'security_guard_phone', 'parking'] } },
  { name: 'update_unit', strict: true, description: 'Save unit details. "" leaves a field as it is.',
    input_schema: { type: 'object', additionalProperties: false, properties: {
      unit_id: S('unit id'), sleeps: S('How many guests, e.g. "4"'), bedrooms: S('e.g. "2"'), bathrooms: S('e.g. "1"'),
      wifi_name: S('Network name'), wifi_password: S('Password'), access_method: { type: 'string', enum: ['', 'Lockbox', 'Smart lock', 'Remote garage door control'] },
      min_nights: S('e.g. "2"'), parking_bays: S('e.g. "1"') },
      required: ['unit_id', 'sleeps', 'bedrooms', 'bathrooms', 'wifi_name', 'wifi_password', 'access_method', 'min_nights', 'parking_bays'] } },
  { name: 'link_calendar', strict: true, description: 'Link a unit to its Airbnb, Booking.com or other calendar (the iCal export link), then sync it, so nights sold there close here. One link per unit.',
    input_schema: { type: 'object', additionalProperties: false, properties: { unit_id: S('unit id'), url: S('The iCal link, e.g. https://www.airbnb.co.za/calendar/ical/….ics') }, required: ['unit_id', 'url'] } },
  { name: 'add_cleaner', strict: true, description: 'Add a cleaner with their WhatsApp number (they get each clean\'s details the night before), the properties they clean (they become the default cleaner there if none is set), and what they\'re paid per clean.',
    input_schema: { type: 'object', additionalProperties: false, properties: { name: S('Their name'), phone: S('Their mobile, e.g. 072 123 4567'), property_ids: { type: 'array', items: { type: 'string' } }, pay_per_clean_rand: S('e.g. "350", or ""') }, required: ['name', 'phone', 'property_ids', 'pay_per_clean_rand'] } },
  { name: 'set_prices', strict: true, description: 'Create a pricing group (a rate card) and put units on it: nightly rate, optional weekend rate, cleaning fee and refundable breakage deposit, in Rand. Weekly (10%) and monthly (20%) discounts are on by default.',
    input_schema: { type: 'object', additionalProperties: false, properties: { unit_ids: { type: 'array', items: { type: 'string' } }, group_name: S('e.g. "2-bed Sandton"'), nightly_rand: S('e.g. "1200"'), weekend_nightly_rand: S('Fri/Sat, or ""'), cleaning_fee_rand: S('or ""'), deposit_rand: S('or ""') }, required: ['unit_ids', 'group_name', 'nightly_rand', 'weekend_nightly_rand', 'cleaning_fee_rand', 'deposit_rand'] } },
  { name: 'set_phone', strict: true, description: 'The host\'s own WhatsApp number, for new bookings, changes and payments.',
    input_schema: { type: 'object', additionalProperties: false, properties: { phone: S('e.g. 082 123 4567') }, required: ['phone'] } },
  { name: 'local_sources', strict: true, description: 'Work out, from the property\'s pin, where Jeeves will get its weather, power and water outages, estate notices, events and restaurants. Show the host the list and ask them to approve it.',
    input_schema: { type: 'object', additionalProperties: false, properties: { property_id: S('property id') }, required: ['property_id'] } },
  { name: 'approve_local_sources', strict: true, description: 'Save the local sources once the host says they\'re right, with any other email addresses they\'ll forward estate or municipal notices from.',
    input_schema: { type: 'object', additionalProperties: false, properties: { property_id: S('property id'), forward_from_emails: S('Other addresses they forward from, comma-separated, or ""') }, required: ['property_id', 'forward_from_emails'] } },
  { name: 'finish_setup', strict: true, description: 'Mark guided setup as finished (when every required step is done, or the host says they\'ll do the rest themselves).',
    input_schema: { type: 'object', additionalProperties: false, properties: {}, required: [] } },
];

async function ownProperty(hostId, id) { return prisma.property.findFirst({ where: { id: String(id || ''), hostId }, select: { id: true, name: true, defaultCleaner: true } }); }
async function ownUnit(hostId, id) { return prisma.unit.findFirst({ where: { id: String(id || ''), property: { hostId } }, select: { id: true, name: true, property: { select: { name: true } }, channels: { select: { id: true } } } }); }
async function geocode(q) {
  const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=za&q=' + encodeURIComponent(q), { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  const a = r.ok ? await r.json() : [];
  return a && a[0] ? { lat: Number(Number(a[0].lat).toFixed(6)), lng: Number(Number(a[0].lon).toFixed(6)), label: clip(a[0].display_name.replace(/, South Africa$/, ''), 160) } : null;
}
const names = (xs) => [...new Set((xs || []).map((n) => clip(n, 60)).filter(Boolean))].slice(0, 40);

async function run(hostId, name, i, saved) {
  const did = (text, to) => saved.push({ text, to });
  switch (name) {
    case 'setup_status': return status(hostId);
    case 'add_property': {
      const pname = clip(i.name, 80);
      if (!pname) return { error: 'Give the property a name.' };
      const units = names(i.unit_names);
      const p = await prisma.property.create({ data: { hostId, name: pname, kind: 'stay', units: { create: (units.length ? units : ['Main']).map((n) => ({ name: n })) } }, select: { id: true, units: { select: { id: true, name: true } } } });
      did(`Added ${pname} with ${p.units.length} unit${p.units.length === 1 ? '' : 's'} (${p.units.map((u) => u.name).join(', ')})`, '/listings');
      let pin = null;
      if (clip(i.address, 200)) pin = await run(hostId, 'set_address', { property_id: p.id, address: i.address }, saved);
      return { property_id: p.id, units: p.units, ...(pin ? { address: pin } : {}) };
    }
    case 'add_units': {
      const p = await ownProperty(hostId, i.property_id);
      if (!p) return { error: 'Unknown property.' };
      const units = names(i.unit_names);
      if (!units.length) return { error: 'Which units?' };
      const made = await Promise.all(units.map((n) => prisma.unit.create({ data: { propertyId: p.id, name: n }, select: { id: true, name: true } })));
      did(`Added ${made.map((u) => u.name).join(', ')} to ${p.name}`, '/listings');
      return { units: made };
    }
    case 'set_address': {
      const p = await ownProperty(hostId, i.property_id);
      const address = clip(i.address, 200);
      if (!p || !address) return { error: !p ? 'Unknown property.' : 'Which address?' };
      let at = null;
      try { at = await geocode(address); } catch (e) { /* saved without a pin */ }
      await prisma.property.update({ where: { id: p.id }, data: { address, ...(at ? { latitude: at.lat, longitude: at.lng } : {}) } });
      did(at ? `Saved the address of ${p.name} and dropped the pin at ${at.label}` : `Saved the address of ${p.name} (the map couldn't find it: drop the pin by hand)`, '/listings');
      return at ? { saved: true, pin_found: at.label } : { saved: true, pin_found: null, note: 'Address saved, but the map could not find it. Ask the host to drop the pin on the Listings page (Location), or try the address with the suburb and city.' };
    }
    case 'update_property': {
      const p = await ownProperty(hostId, i.property_id);
      if (!p) return { error: 'Unknown property.' };
      const data = {}, t = (k, v, n = 4000) => { if (clip(v, n)) data[k] = String(v).trim().slice(0, n); };
      t('description', i.description); t('houseRules', i.house_rules); t('backupPower', i.backup_power, 200); t('backupWater', i.backup_water, 200);
      t('securityName', i.security_guard_name, 80); t('securityPhone', i.security_guard_phone, 30); t('parkingNotes', i.parking, 300);
      if (time(i.check_in_time)) data.checkInTime = time(i.check_in_time);
      if (time(i.check_out_time)) data.checkOutTime = time(i.check_out_time);
      if (!Object.keys(data).length) return { error: 'Nothing to save.' };
      await prisma.property.update({ where: { id: p.id }, data });
      did(`Saved ${p.name}: ${Object.keys(data).map((k) => ({ description: 'description', houseRules: 'house rules', backupPower: 'backup power', backupWater: 'backup water', securityName: 'security', securityPhone: 'security number', parkingNotes: 'parking', checkInTime: 'check-in time', checkOutTime: 'check-out time' }[k])).join(', ')}`, '/listings');
      return { saved: Object.keys(data) };
    }
    case 'update_unit': {
      const u = await ownUnit(hostId, i.unit_id);
      if (!u) return { error: 'Unknown unit.' };
      const data = {};
      if (int(i.sleeps)) data.capacity = int(i.sleeps);
      if (int(i.bedrooms)) data.bedrooms = int(i.bedrooms);
      if (int(i.bathrooms)) data.bathrooms = int(i.bathrooms);
      if (int(i.min_nights)) data.minNights = int(i.min_nights);
      if (int(i.parking_bays)) data.parkingBays = int(i.parking_bays);
      if (clip(i.wifi_name, 80)) data.wifiName = clip(i.wifi_name, 80);
      if (String(i.wifi_password || '').trim()) data.wifiPassword = String(i.wifi_password).trim().slice(0, 80);
      if (i.access_method) data.accessMethod = i.access_method;
      if (!Object.keys(data).length) return { error: 'Nothing to save.' };
      await prisma.unit.update({ where: { id: u.id }, data });
      did(`Saved ${u.property.name} · ${u.name}: ${Object.keys(data).map((k) => ({ capacity: 'sleeps', bedrooms: 'bedrooms', bathrooms: 'bathrooms', minNights: 'minimum nights', parkingBays: 'parking', wifiName: 'Wi-Fi name', wifiPassword: 'Wi-Fi password', accessMethod: 'how guests get in' }[k])).join(', ')}`, '/listings');
      return { saved: Object.keys(data) };
    }
    case 'link_calendar': {
      const u = await ownUnit(hostId, i.unit_id);
      const url = String(i.url || '').trim();
      if (!u) return { error: 'Unknown unit.' };
      if (!/^https:\/\/[^\s"'<>]+$/i.test(url)) return { error: 'That isn\'t a calendar link. It starts with https:// (in Airbnb: Calendar › Availability › Connect calendars › Export calendar; in Booking.com: Rates & availability › Sync calendars › Export).' };
      if (/airbnb\.[a-z.]+\/rooms\//i.test(url)) return { error: 'That\'s the listing page, not the calendar link. In Airbnb go to Calendar › Availability › Connect calendars › Export calendar, and copy that link (it ends in .ics).' };
      const clash = await prisma.channelConnection.findFirst({ where: { importUrl: url, unitId: { not: u.id }, unit: { property: { hostId } } }, include: { unit: { include: { property: true } } } });
      if (clash) return { error: `That link is already on ${clash.unit.property.name} · ${clash.unit.name}. Each unit needs its own calendar link.` };
      const type = /airbnb\./i.test(url) ? 'airbnb' : /booking\.com/i.test(url) ? 'booking' : /lekkeslaap/i.test(url) ? 'lekkeslaap' : 'other';
      const existing = u.channels[0];
      if (existing) await prisma.channelConnection.update({ where: { id: existing.id }, data: { importUrl: url, type } });
      else await prisma.channelConnection.create({ data: { unitId: u.id, type, importUrl: url } });
      let summary = null;
      try { summary = await require('./sync').syncUnit(u.id); } catch (e) { summary = { error: e.message }; }
      const bad = summary && (summary.error || summary.failed > 0);
      const site = { booking: 'Booking.com ', airbnb: 'Airbnb ' }[type] || '';
      did(`Linked ${u.property.name} · ${u.name} to its ${site}calendar${bad ? ' (the first sync failed: check the link)' : ' and synced it'}`, '/calendar');
      return bad ? { linked: true, type, sync_failed: true, note: 'The link is saved but the calendar could not be read. Ask the host to copy the export link again (it ends in .ics), and check it opens in a browser.' }
        : { linked: true, type, bookings_added: summary.added || 0, bookings_updated: summary.updated || 0 };
    }
    case 'add_cleaner': {
      const cname = clip(i.name, 60), phone = clip(i.phone, 30).replace(/[^\d+ ]/g, '');
      if (!cname) return { error: 'What is the cleaner\'s name?' };
      if (phone.replace(/\D/g, '').length < 9) return { error: 'Ask for their mobile number: they get each clean on WhatsApp.' };
      const props = (await Promise.all((i.property_ids || []).map((id) => ownProperty(hostId, id)))).filter(Boolean);
      const found = await prisma.serviceProvider.findFirst({ where: { hostId, role: 'Cleaner', name: cname } });
      const ids = props.map((p) => p.id);
      if (found) await prisma.serviceProvider.update({ where: { id: found.id }, data: { phone, propertyIds: [...new Set([...(Array.isArray(found.propertyIds) ? found.propertyIds : []), ...ids])] } });
      else await prisma.serviceProvider.create({ data: { hostId, name: cname, role: 'Cleaner', phone, propertyIds: ids } });
      const rate = cents(i.pay_per_clean_rand);
      const defaulted = [];
      for (const p of props) {
        const data = {};
        if (!p.defaultCleaner) { data.defaultCleaner = cname; defaulted.push(p.name); }
        if (rate) data.cleanRateCents = rate;
        if (Object.keys(data).length) await prisma.property.update({ where: { id: p.id }, data });
      }
      did(`${found ? 'Updated' : 'Added'} cleaner ${cname}${defaulted.length ? `, the default cleaner at ${defaulted.join(', ')}` : ''}${rate ? `, paid R${rate / 100} a clean` : ''}`, '/team');
      return { saved: true, default_cleaner_at: defaulted };
    }
    case 'set_prices': {
      const nightly = cents(i.nightly_rand);
      if (!nightly) return { error: 'What is the nightly rate?' };
      const units = (await Promise.all((i.unit_ids || []).map((id) => ownUnit(hostId, id)))).filter(Boolean);
      if (!units.length) return { error: 'Which units?' };
      const g = await prisma.pricingGroup.create({ data: { hostId, name: clip(i.group_name, 60) || 'Standard', firstNightCents: nightly, additionalNightCents: nightly,
        weekendNightCents: cents(i.weekend_nightly_rand), cleaningCents: cents(i.cleaning_fee_rand) || 0, breakageDepositCents: cents(i.deposit_rand) || 0 } });
      await prisma.unit.updateMany({ where: { id: { in: units.map((u) => u.id) } }, data: { pricingGroupId: g.id } });
      did(`Prices "${g.name}": R${nightly / 100} a night${g.weekendNightCents ? `, R${g.weekendNightCents / 100} Fri/Sat` : ''}${g.cleaningCents ? `, R${g.cleaningCents / 100} cleaning` : ''}${g.breakageDepositCents ? `, R${g.breakageDepositCents / 100} deposit` : ''} for ${units.length} unit${units.length === 1 ? '' : 's'}`, '/listings/pricing');
      return { group_id: g.id, units: units.length, note: 'Weekly 10% and monthly 20% discounts are on. Seasonal prices, early check-in and late checkout fees are on the Pricing page.' };
    }
    case 'set_phone': {
      const phone = clip(i.phone, 30).replace(/[^\d+ ]/g, '');
      if (phone.replace(/\D/g, '').length < 9) return { error: 'That doesn\'t look like a mobile number.' };
      await prisma.host.update({ where: { id: hostId }, data: { contactPhone: phone } });
      did('Saved your WhatsApp number', '/settings');
      return { saved: true };
    }
    case 'local_sources': {
      const r = await require('./localSources').proposal(String(i.property_id || ''), hostId);
      return r || { error: 'Unknown property.' };
    }
    case 'approve_local_sources': {
      const r = await require('./localSources').approve(String(i.property_id || ''), hostId, { noticeEmails: String(i.forward_from_emails || '').trim() ? i.forward_from_emails : null });
      if (!r) return { error: 'Unknown property.' };
      if (!r.ready) return r;
      did(`Approved the local sources for ${r.property.name}`, '/listings');
      return { approved: true, notices_address: r.noticesAddress, forward_from: r.forwardFrom };
    }
    case 'finish_setup': {
      await prisma.host.update({ where: { id: hostId }, data: { setupDoneAt: new Date() } });
      return { finished: true };
    }
    default: return { error: 'Unknown tool' };
  }
}

const SYSTEM = `You are Buzzy, SimonStays' AI guide for new hosts. You walk a host through getting their short-stay listing live, one short question at a time, and save each answer with your tools as you go. ${require('./agents').HONEST}

Who you are: warm, upbeat and efficient, with a light buzz of humour now and then. Never pushy. Plain South African English, Rands like R1 200. Short messages (1 to 4 sentences), one question at a time, plain text, no markdown.

How to work:
- Start with setup_status, then take the first step that isn't done, in this order: property and units, address and pin, local sources, prices, calendar links, Wi-Fi and how guests get in, check-in and check-out times, house rules and description, backup power and water, cleaners, the host's WhatsApp number. Skip what's done. Several units can share one answer ("same Wi-Fi for all?").
- Ask for exactly what the tool needs. When they answer, save it straight away and say briefly what you saved. Never invent details: if something is unclear, ask.
- The address: save it with set_address, then tell them where the pin landed and that they can nudge it on the Listings page. The pin matters: outages, weather, events and restaurants are all matched to it.
- Local sources: once the pin is in, call local_sources and show the list plainly (one line each), saying which are automatic and which need them to forward emails to the notices address. Ask if it looks right and whether they'll forward from any address other than their login email. Then approve_local_sources.
- Calendars: explain where to find the link when they need it. Airbnb: Calendar, then Availability, then Connect calendars, then Export calendar (the link ends in .ics). Booking.com: Rates & availability, then Sync calendars, then Export. Each unit needs its own link. After link_calendar, say how many bookings came in, or that the link failed.
- Prices: nightly rate, then optionally a weekend rate, the cleaning fee and a refundable breakage deposit. Units with the same price share a group.
- Cleaners: name, WhatsApp number, which properties, and pay per clean. They get a WhatsApp the night before each clean and fill in a cleaning report with photos.
- Some things are done on their own page; send the host there with the page name when you reach them: photos (Listings: at least 5, bright and landscape), bank details for payouts (Money › Billing details; never ask for bank details in chat), guest messages (Inbox › Scheduled) and a smart lock (Listings › Smart locks). Then carry on with the next step.
- Never ask for passwords to Airbnb, Booking.com, email or banking. Never share one host's details with another.
- When every required step is done (or they'd rather finish later), call finish_setup, congratulate them, and tell them Becca (host support) is in the corner for anything day to day, and Jeeves looks after their guests from booking to check-out.

What SimonStays gives hosts (say it when they ask, briefly): an AI team that works alongside Airbnb and Booking.com, not instead of them. Jeeves is the guests' concierge day and night (restaurants with Eat Out ratings, events nearby, the weather, outages, questions about the apartment, early check-in and late checkout). Todd answers people browsing SimonStays. Clement runs cleaners and repairs. Becca is host support. The concierge and tools are free for now; SimonStays takes 10% only on bookings made on SimonStays.`;

const SCHEMA = { type: 'object', additionalProperties: false, properties: { message: { type: 'string' } }, required: ['message'] };

async function chat({ hostId, message, history = [] }) {
  if (!claude.enabled()) return { message: 'Buzzy isn’t available right now. The Getting started steps on Today walk you through it.', saved: [] };
  const turns = [];
  for (const h of (history || []).slice(-20)) {
    const role = h && h.role === 'assistant' ? 'assistant' : 'user';
    const text = clip(h && h.text, 2000);
    if (!text || (!turns.length && role !== 'user')) continue;
    if (turns.length && turns[turns.length - 1].role === role) turns[turns.length - 1].content += '\n' + text;
    else turns.push({ role, content: text });
  }
  if (turns.length && turns[turns.length - 1].role === 'user') turns.pop();
  const messages = [...turns, { role: 'user', content: String(message) }];
  const host = await prisma.host.findUnique({ where: { id: hostId }, select: { name: true } });
  const base = {
    model: claude.MODEL, max_tokens: 8000, thinking: { type: 'adaptive' },
    output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
    tools: TOOLS,
    system: [{ type: 'text', text: SYSTEM }, { type: 'text', text: `The host's name: ${(host && host.name) || 'not given'}. Today: ${new Date(Date.now() + 2 * 3600e3).toISOString().slice(0, 10)}.` }],
  };
  const saved = [];
  let resp = null;
  for (let round = 0; round < 8; round++) {
    resp = await claude.create({ ...base, messages, ...(round === 7 ? { tool_choice: { type: 'none' } } : {}) });
    if (!resp || resp.stop_reason !== 'tool_use') break;
    messages.push({ role: 'assistant', content: resp.content });
    const results = [];
    for (const b of resp.content.filter((x) => x.type === 'tool_use')) {
      let out;
      try { out = await run(hostId, b.name, b.input || {}, saved); } catch (e) { console.error('[buzzy]', b.name, e.message); out = { error: 'That didn\'t save: ' + clip(e.message, 160) }; }
      results.push({ type: 'tool_result', tool_use_id: b.id, content: JSON.stringify(out), ...(out && out.error ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  const d = claude.jsonOf(resp);
  return { message: (d && String(d.message || '').trim()) || 'Sorry, I lost my thread there. Could you say that again?', saved };
}

module.exports = { chat, run, status, TOOLS };
