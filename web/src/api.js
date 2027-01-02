// Thin fetch wrapper. Token is kept in localStorage and sent as a Bearer header.
// Served by the API itself at /hosting → same origin. Otherwise the build-time
// API address (old static site), or the local dev server.
const BASE = window.location.pathname.startsWith('/hosting')
  ? window.location.origin
  : (import.meta.env.VITE_API_BASE || 'http://localhost:4000');

// True on the live site (not a local dev server), for live-only side effects.
export const IS_LIVE = !/^(localhost|127\.|192\.168\.)/.test(window.location.hostname);

// The old host address hands its sign-in over once in the URL fragment
// (#t=…) so hosts aren't asked to sign in again after the move. Strip it at once.
(function takeHandoff() {
  const m = /[#&]t=([^&]+)/.exec(window.location.hash || '');
  if (!m) return;
  try { localStorage.setItem('staysync_token', decodeURIComponent(m[1])); } catch { /* ignore */ }
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
})();

let token = localStorage.getItem('staysync_token') || null;

export function setToken(t) {
  token = t;
  if (t) localStorage.setItem('staysync_token', t);
  else localStorage.removeItem('staysync_token');
}
export function getToken() { return token; }

// The API server's base URL (where OAuth callbacks etc. live).
export function apiBaseUrl() { return BASE; }

// Public URL for a stored photo's bytes (usable directly in <img src>).
// Open a file on a message. It's private, so it's fetched with the host's token.
export async function openMessageAttachment(id) {
  const win = window.open('', '_blank'); // opened now, or a popup blocker stops it
  const res = await fetch(`${BASE}/messages/attachments/${id}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) { if (win) win.close(); throw new Error('Could not open that file.'); }
  const url = URL.createObjectURL(await res.blob());
  if (win) win.location = url; else window.location = url;
}

// A guest's profile picture or ID, which only the admin can fetch. Answers a local URL and its type.
export async function guestDocumentFile(accountId, kind) {
  const res = await fetch(`${BASE}/admin/guests/${accountId}/documents/${kind}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new Error('Could not open that file.');
  const blob = await res.blob();
  return { url: URL.createObjectURL(blob), type: blob.type };
}

export function photoUrl(id) { return `${BASE}/photos/${id}`; }

// Public, shareable URL of a form. Cleaners and contractors use /team/… (no
// sign-in); guests normally report damage from their trip.
export function formLink(type, hostId) { return `${BASE}/${type === 'clean' ? 'team/clean' : type === 'repair' ? 'team/repair' : 'report'}?host=${encodeURIComponent(hostId)}`; }

// A referral code from the link a new host came through (/host?ref=CODE),
// kept by the public site in localStorage, or still in this page's address.
function referralCode() {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get('ref');
    return (fromUrl || localStorage.getItem('ss_ref') || '').trim() || undefined;
  } catch { return undefined; }
}

async function req(method, path, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error((data && data.error) || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const api = {
  // auth
  register: (email, password, name, referredBy) => req('POST', '/auth/register', { email, password, name, referredBy, ref: referralCode() }),
  myReferral: () => req('GET', '/auth/referral'),
  adminReferrals: () => req('GET', '/admin/referrals'),
  markReferralPaid: (id) => req('POST', `/admin/referrals/${id}/paid`),
  login: (email, password) => req('POST', '/auth/login', { email, password }),
  // Emails a reset link; the new password is set on the travelling page, for both sides.
  forgotPassword: (email) => req('POST', '/public/account/forgot-password', { email, next: 'hosting' }),
  me: () => req('GET', '/auth/me'),
  // One account: a travelling session for this host (finds or creates the guest side).
  guestSession: () => req('POST', '/auth/guest-session'),
  // A signed-in guest (token from the travelling side) opens a hosting account.
  becomeHost: (guestToken) => fetch(`${BASE}/public/account/become-host`, { method: 'POST', headers: { Authorization: `Bearer ${guestToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ ref: referralCode() }) })
    .then(async (r) => { const d = await r.json().catch(() => ({})); if (!r.ok) { const e = new Error(d.error || `HTTP ${r.status}`); e.data = d; throw e; } return d; }),

  // super-admin: list all hosts + sign in as one
  adminListHosts: () => req('GET', '/admin/hosts'),
  adminImpersonate: (hostId) => req('POST', `/admin/impersonate/${hostId}`),
  adminProperties: () => req('GET', '/admin/properties'),
  adminEmailPreview: (bookingId) => req('POST', `/admin/transactions/${bookingId}/email-preview`),
  adminEmailDetails: (bookingId) => req('POST', `/admin/transactions/${bookingId}/email-details`),
  adminGuests: (hostId) => req('GET', `/admin/guests${hostId ? `?hostId=${encodeURIComponent(hostId)}` : ''}`),
  adminTransactions: (f = {}) => req('GET', `/admin/transactions?${new URLSearchParams(Object.entries(f).filter(([, v]) => v))}`),
  adminBriefing: () => req('POST', '/admin/briefing'),
  adminRefunds: (hostId) => req('GET', `/admin/refunds${hostId ? `?hostId=${encodeURIComponent(hostId)}` : ''}`),
  adminStartRefund: (bookingId, amountCents, note, evidence = {}, early = false) => req('POST', `/admin/refunds/booking/${bookingId}/start`, { amountCents, note, ...evidence, early }),
  adminRefundPaidByHand: (bookingId, amountCents, reference, note) => req('POST', `/admin/refunds/booking/${bookingId}/paid-by-hand`, { amountCents, reference, note }),
  adminRefundEvidence: (bookingId) => req('GET', `/admin/refunds/booking/${bookingId}/evidence`),
  adminAddRefundEvidence: (id, evidence) => req('POST', `/admin/refunds/${id}/evidence`, evidence),
  adminRemoveRefundEvidence: (id, what) => req('DELETE', `/admin/refunds/${id}/evidence`, what),
  adminAskGuestRefund: (id) => req('POST', `/admin/refunds/${id}/ask-guest`),
  adminApproveRefund: (id, amountCents) => req('POST', `/admin/refunds/${id}/approve`, { amountCents }),
  adminRefundPaid: (id, reference) => req('POST', `/admin/refunds/${id}/paid`, { reference }),
  adminTestRefunds: () => req('GET', '/admin/test-refunds'),
  adminSendTestRefund: (transactionId, amountCents) => req('POST', '/admin/test-refunds', { transactionId, amountCents }),
  adminSendRefund: (id) => req('POST', `/admin/refunds/${id}/send`),
  adminResolveRefund: (id, outcome, reference) => req('POST', `/admin/refunds/${id}/resolve`, { outcome, reference }),
  adminCancelRefund: (id) => req('DELETE', `/admin/refunds/${id}`),
  adminMessageThreads: (hostId) => req('GET', `/admin/messages${hostId ? `?hostId=${encodeURIComponent(hostId)}` : ''}`),
  adminMessageThread: (bookingId) => req('GET', `/admin/messages/${bookingId}`),

  // account: payout details + credential management
  getAccount: () => req('GET', '/account'),
  saveAccount: (data) => req('PUT', '/account/profile', data),
  changePassword: (currentPassword, newPassword) => req('PUT', '/account/password', { currentPassword, newPassword }),
  changeEmail: (currentPassword, newEmail) => req('PUT', '/account/email', { currentPassword, newEmail }),
  uploadAccountPhoto: (dataBase64, contentType) => req('POST', '/account/photo', { dataBase64, contentType }),
  deleteAccountPhoto: () => req('DELETE', '/account/photo'),
  listPayments: () => req('GET', '/account/payments'),

  // properties + units
  listProperties: () => req('GET', '/properties'),
  createProperty: (name, address, kind) => req('POST', '/properties', { name, address, kind }),
  updateProperty: (id, name) => req('PATCH', `/properties/${id}`, { name }),
  setCleanRate: (id, cleanRateCents) => req('PATCH', `/properties/${id}`, { cleanRateCents }),
  reorderProperties: (ids) => req('PUT', '/properties/reorder', { ids }),
  deleteProperty: (id) => req('DELETE', `/properties/${id}`),
  copyListing: (id, fromId) => req('POST', `/properties/${id}/copy-from`, { fromId }), // copy another listing into this one
  createUnit: (propertyId, name, capacity) => req('POST', '/units', { propertyId, name, capacity }),
  getUnit: (id) => req('GET', `/units/${id}`),
  deleteUnit: (id) => req('DELETE', `/units/${id}`),
  cleaningJob: (key) => req('GET', `/cleaners/job/${encodeURIComponent(key)}`),
  setJobCleaner: (key, cleaner) => req('PUT', `/cleaners/job/${encodeURIComponent(key)}/cleaner`, { cleaner }),
  sendJobWhatsApp: (key) => req('POST', `/cleaners/job/${encodeURIComponent(key)}/whatsapp`),
  clearJobReport: (key) => req('POST', `/cleaners/job/${encodeURIComponent(key)}/clear-report`),
  markIssueFixed: (unitId, id) => req('POST', '/cleaners/issues/fixed', { unitId, id }),
  cleaningDay: (date) => req('GET', `/cleaners/day${date ? `?date=${date}` : ''}`),
  unitBookings: (id, from, to) => req('GET', `/units/${id}/bookings?from=${from}&to=${to}`),
  getNightRates: (id, from, to) => req('GET', `/units/${id}/night-rates?from=${from}&to=${to}`),
  // Every unit's nightly website price for the main calendar, with its make-up.
  calendarRates: (from, to) => req('GET', `/units/rates?from=${from}&to=${to}`),
  setNightPrices: (id, dates, priceCents) => req('PUT', `/units/${id}/night-prices`, { dates, priceCents }),
  syncUnit: (id) => req('POST', `/units/${id}/sync`),
  setCalendar: (id, importUrl) => req('PUT', `/units/${id}/calendar`, { importUrl }),

  // channels
  listChannels: (unitId) => req('GET', `/units/${unitId}/channels`),
  addChannel: (unitId, type, importUrl, label) => req('POST', `/units/${unitId}/channels`, { type, importUrl, label }),
  deleteChannel: (channelId) => req('DELETE', `/channels/${channelId}`),

  // guest-name email ingest
  ingestEmail: (subject, body) => req('POST', '/email/ingest', { subject, body }),
  pollEmail: () => req('POST', '/email/poll'), // pull the Zoho Airbnb folder now

  // biller profile + invoices
  getBiller: () => req('GET', '/biller'),
  saveBiller: (data) => req('PUT', '/biller', data),
  listInvoices: () => req('GET', '/invoices'),
  getInvoice: (id) => req('GET', `/invoices/${id}`),
  createInvoice: (payload) => req('POST', '/invoices', payload),
  updateInvoice: (id, payload) => req('PATCH', `/invoices/${id}`, payload),
  duplicateInvoice: (id) => req('POST', `/invoices/${id}/duplicate`),
  refreshInvoiceBiller: (id) => req('POST', `/invoices/${id}/refresh-biller`),
  deleteInvoice: (id) => req('DELETE', `/invoices/${id}`),

  // pricing groups (units in a group share one rate card) + quotes
  quoteUnit: (unitId, body) => req('POST', `/units/${unitId}/quote`, body),
  quoteBooking: (bookingId) => req('GET', `/bookings/${bookingId}/quote`),
  listGroups: () => req('GET', '/groups'),
  createGroup: (name) => req('POST', '/groups', { name }),
  updateGroup: (id, data) => req('PUT', `/groups/${id}`, data),
  deleteGroup: (id) => req('DELETE', `/groups/${id}`),
  assignUnitGroup: (unitId, pricingGroupId) => req('PATCH', `/units/${unitId}`, { pricingGroupId }),

  // listings (descriptions + photos) for the property/unit content manager
  getListings: () => req('GET', '/listings'),

  // Township Stays: the host's plan, credit, payments and leads
  township: () => req('GET', '/host-township'),
  townshipPlan: (data) => req('PATCH', '/host-township/plan', data), // { plan }
  townshipTopup: (amountCents) => req('POST', '/host-township/topup', { amountCents }),
  townshipPayMonths: (propertyId, months) => req('POST', '/host-township/pay-months', { propertyId, months }),
  // Township Stays: Platform admin
  adminTownship: () => req('GET', '/admin/township'),
  adminTownshipSettings: (data) => req('PUT', '/admin/township/settings', data),
  adminTownshipListing: (id, data) => req('PATCH', `/admin/township/listings/${id}`, data),
  adminTownshipCredit: (hostId, amountCents, note) => req('POST', `/admin/township/hosts/${hostId}/credit`, { amountCents, note }),
  adminTownshipMonth: (id, note) => req('POST', `/admin/township/listings/${id}/month`, { note }),
  securityTest: (id) => req('POST', `/properties/${id}/security-test`),
  saveProperty: (id, data) => req('PATCH', `/properties/${id}`, data), // { name, address, description }
  saveUnit: (id, data) => req('PATCH', `/units/${id}`, data), // { name, capacity, description }
  addPropertyPhoto: (propertyId, payload) => req('POST', `/photos/property/${propertyId}`, payload),
  addUnitPhoto: (unitId, payload) => req('POST', `/photos/unit/${unitId}`, payload),
  setPhotoSort: (id, sort) => req('PATCH', `/photos/${id}`, { sort }),
  deletePhoto: (id) => req('DELETE', `/photos/${id}`),

  // smart locks
  getSmartLocks: () => req('GET', '/smartlocks'),
  setLockBattery: (unitId, lockBattery) => req('PATCH', `/units/${unitId}`, { lockBattery }),
  setBookingCode: (bookingId, accessCode) => req('PATCH', `/bookings/${bookingId}`, { accessCode }),
  // RemoteLock provider connection
  saveLockProvider: (data) => req('POST', '/smartlocks/provider', data),
  disconnectLockProvider: () => req('DELETE', '/smartlocks/provider'),
  connectLock: (data) => req('POST', '/smartlocks/connect', data),
  getLockDevices: () => req('GET', '/smartlocks/devices'),
  linkLockDevice: (unitId, deviceId, deviceName) => req('POST', `/smartlocks/units/${unitId}/link`, { deviceId, deviceName }),
  syncLocks: () => req('POST', '/smartlocks/sync'),

  // cleaner names (for dropdowns) — derived from the service-provider directory
  listCleaners: () => req('GET', '/cleaners'),
  saveCleaners: (cleaners) => req('PUT', '/cleaners', { cleaners }),

  // service providers (cleaners, electricians, plumbers, handymen…)
  listProviders: () => req('GET', '/providers'),
  createProvider: (data) => req('POST', '/providers', data),
  updateProvider: (id, data) => req('PUT', `/providers/${id}`, data),
  deleteProvider: (id) => req('DELETE', `/providers/${id}`),
  toggleGoTo: (id) => req('POST', `/providers/${id}/goto`),
  listRepairJobs: () => req('GET', '/providers/repairs'),

  // guest contact book
  onboarding: () => req('GET', '/onboarding'),
  hostTraffic: (days = 30) => req('GET', `/traffic?days=${days}`),
  adminBubbles: () => req('GET', '/admin/bubbles'),
  flagBubbleUnit: (id, unitId, reason) => req('POST', `/bubbles/${id}/units/${unitId}/flag`, { reason }),
  listBubbles: () => req('GET', '/bubbles'),
  createBubble: (b) => req('POST', '/bubbles', b),
  deleteBubble: (id) => req('DELETE', `/bubbles/${id}`),
  addBubbleUnit: (id, unitId) => req('POST', `/bubbles/${id}/units`, { unitId }),
  removeBubbleUnit: (id, unitId) => req('DELETE', `/bubbles/${id}/units/${unitId}`),
  saveBubbleRules: (id, rule) => req('PUT', `/bubbles/${id}/rules`, rule),
  listGuests: (q = '') => req('GET', `/guests${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  createGuest: (data) => req('POST', '/guests', data),
  updateGuest: (id, data) => req('PUT', `/guests/${id}`, data),
  deleteGuest: (id) => req('DELETE', `/guests/${id}`),
  importGuestsFromBookings: () => req('POST', '/guests/import-from-bookings'),

  // forms (admin): design templates + review submissions
  listFormTemplates: () => req('GET', '/forms/templates'), // { damage, cleanForms }
  saveDamageForm: (data) => req('PUT', '/forms/templates/damage', data),
  saveRepairForm: (data) => req('PUT', '/forms/templates/repair', data),
  createCleanForm: (data) => req('POST', '/forms/clean-forms', data),
  updateCleanForm: (id, data) => req('PUT', `/forms/clean-forms/${id}`, data),
  deleteCleanForm: (id) => req('DELETE', `/forms/clean-forms/${id}`),
  listFormSubmissions: (qs = '') => req('GET', `/forms/submissions${qs}`),
  getFormSubmission: (id) => req('GET', `/forms/submissions/${id}`),
  getSubmissionHistory: (id, limit = 6) => req('GET', `/forms/submissions/${id}/history?limit=${limit}`),
  updateFormSubmission: (id, data) => req('PATCH', `/forms/submissions/${id}`, data),
  deleteFormSubmission: (id) => req('DELETE', `/forms/submissions/${id}`),
  analyzePurchase: (id) => req('POST', `/forms/submissions/${id}/analyze`),
  remindCleaner: (id) => req('POST', `/bookings/${id}/remind-cleaner`),
  linkGuestbook: (id) => req('POST', `/bookings/${id}/guestbook-link`),
  toggleExtrasPaid: (id) => req('POST', `/bookings/${id}/extras-paid`),

  // guest messaging: conversations, saved messages, scheduled messages
  messageMeta: () => req('GET', '/messages/meta'),
  listDocuments: () => req('GET', '/documents'),
  uploadDocument: (data) => req('POST', '/documents', data),
  deleteDocument: (id) => req('DELETE', `/documents/${id}`),
  messageUnread: () => req('GET', '/messages/unread'),
  messageThreads: () => req('GET', '/messages/threads'),
  messageRecipients: (q = '') => req('GET', `/messages/recipients${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  bookingMessages: (bookingId) => req('GET', `/messages/booking/${bookingId}`),
  listRatings: () => req('GET', '/ratings'),
  rateGuest: (bookingId, scores, comment) => req('POST', `/ratings/booking/${bookingId}`, { scores, comment }),
  guestRating: (bookingId) => req('GET', `/ratings/booking/${bookingId}/guest`),
  unsendMessage: (bookingId, messageId) => req('POST', `/messages/booking/${bookingId}/messages/${messageId}/unsend`),
  sendMessage: (bookingId, body, scheduleId) => req('POST', `/messages/booking/${bookingId}`, { body, scheduleId: scheduleId || undefined }),
  createTripInvite: (bookingId) => req('POST', `/messages/booking/${bookingId}/invite`),
  removeTraveller: (bookingId, accountId) => req('DELETE', `/messages/booking/${bookingId}/travellers/${accountId}`),
  sendInvoice: (bookingId, lines, note) => req('POST', `/messages/booking/${bookingId}/invoice`, { lines, note }),
  changeQuote: (bookingId, checkIn, checkOut) => req('GET', `/messages/booking/${bookingId}/change-quote?${new URLSearchParams({ checkIn, checkOut })}`),
  sendChange: (bookingId, lines, note) => req('POST', `/messages/booking/${bookingId}/change`, { lines, note }),
  markChangePaid: (bookingId, offerId) => req('POST', `/messages/booking/${bookingId}/offers/${offerId}/mark-paid`),
  cancelBooking: (bookingId, refundCents) => req('POST', `/messages/booking/${bookingId}/cancel`, { refundCents }),
  markRefunded: (bookingId, refundCents) => req('POST', `/messages/booking/${bookingId}/refund`, { refundCents }),
  closeEnquiry: (bookingId) => req('POST', `/messages/booking/${bookingId}/close`),
  renderMessage: (bookingId, body) => req('POST', '/messages/render', { bookingId, body }),
  listMessageTemplates: () => req('GET', '/messages/templates'),
  createMessageTemplate: (data) => req('POST', '/messages/templates', data),
  updateMessageTemplate: (id, data) => req('PATCH', `/messages/templates/${id}`, data),
  deleteMessageTemplate: (id) => req('DELETE', `/messages/templates/${id}`),
  listMessageSchedules: () => req('GET', '/messages/schedules'),
  createMessageSchedule: (data) => req('POST', '/messages/schedules', data),
  updateMessageSchedule: (id, data) => req('PATCH', `/messages/schedules/${id}`, data),
  deleteMessageSchedule: (id) => req('DELETE', `/messages/schedules/${id}`),

  // Teaching Todd and Jeeves (the guest agents' knowledge)
  teachStatus: () => req('GET', '/teach/status'),
  teachCount: () => req('GET', '/teach/count'),
  teachQuestions: (status) => req('GET', `/teach/questions?status=${status}`),
  teachAnswer: (id, data) => req('POST', `/teach/questions/${id}/answer`, data),
  teachOffer: (id, data) => req('POST', `/teach/questions/${id}/offer`, data),
  teachDismiss: (id) => req('POST', `/teach/questions/${id}/dismiss`),
  listKnowledge: () => req('GET', '/teach/knowledge'),
  createKnowledge: (data) => req('POST', '/teach/knowledge', data),
  updateKnowledge: (id, data) => req('PATCH', `/teach/knowledge/${id}`, data),
  deleteKnowledge: (id) => req('DELETE', `/teach/knowledge/${id}`),

  // competitor market intelligence (the "building fill" / market-watch view)
  marketCompetitors: () => req('GET', '/market/competitors'),
  marketAddCompetitor: (data) => req('POST', '/market/competitors', data),
  marketUpdateCompetitor: (id, data) => req('PATCH', `/market/competitors/${id}`, data),
  marketProbe: (id, days) => req('POST', `/market/competitors/${id}/probe`, { days }),
  marketPrices: (competitorId, days = 30) => req('GET', `/market/prices?competitorId=${competitorId || ''}&days=${days}`),
  marketOccupancy: (competitorId, days = 30) => req('GET', `/market/occupancy?competitorId=${competitorId || ''}&days=${days}`),

  // bookings
  availability: (unitId, checkIn, checkOut) =>
    req('GET', `/units/${unitId}/availability?checkIn=${checkIn}&checkOut=${checkOut}`),
  hostAgentStatus: () => req('GET', '/host-agent/status'),
  hostAgent: (payload) => req('POST', '/host-agent', payload),
  setupAgentStatus: () => req('GET', '/setup-agent/status'),
  setupAgent: (payload) => req('POST', '/setup-agent', payload),
  localSources: (propertyId) => req('GET', `/local-sources/${propertyId}`),
  approveLocalSources: (propertyId, noticeEmails) => req('POST', `/local-sources/${propertyId}/approve`, { noticeEmails }),
  approveHandoff: (id) => req('POST', `/host-agent/handoffs/${id}/approve`, {}),
  declineHandoff: (id) => req('POST', `/host-agent/handoffs/${id}/decline`, {}),
  createBooking: (unitId, payload) => req('POST', `/units/${unitId}/bookings`, payload),
  createFloating: (payload) => req('POST', '/bookings/floating', payload),
  listFloating: (from, to) => req('GET', `/bookings/floating?from=${from}&to=${to}`),
  updateBooking: (id, payload) => req('PATCH', `/bookings/${id}`, payload),
  confirmBooking: (id) => req('POST', `/bookings/${id}/confirm`),
  searchBookings: (q) => req('GET', `/bookings/search?q=${encodeURIComponent(q)}`),
  deleteBooking: (id) => req('DELETE', `/bookings/${id}`),
  // Statements of account (deposit less repairs)
  statementBookingsForRepair: (submissionId) => req('GET', `/statements/repair/${submissionId}`),
  statementFor: (bookingId) => req('GET', `/statements/booking/${bookingId}`),
  saveStatement: (bookingId, body) => req('PUT', `/statements/booking/${bookingId}`, body),
  addStatementFile: (id, file) => req('POST', `/statements/${id}/files`, file),
  addStatementPhoto: (id, file) => req('POST', `/statements/${id}/photos`, file),
  removeStatementFile: (id, fileId) => req('DELETE', `/statements/${id}/files/${fileId}`),
  sendStatement: (id, message = true) => req('POST', `/statements/${id}/send`, { message }),
  deleteStatement: (id) => req('DELETE', `/statements/${id}`),
};
