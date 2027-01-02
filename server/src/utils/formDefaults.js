// Starter questions for each form type. These are just defaults — the host edits
// and reorders them in the admin (they're stored as FormTemplate.fields JSON).
// Field types the renderer understands:
//   text | textarea | number | money | select | checkbox | date | rating | photos

const TYPES = ['damage', 'clean', 'repair'];

const DEFAULTS = {
  damage: {
    title: 'Report an issue',
    description: 'Found something damaged or not properly cleaned? Tell us and add photos so we can fix it fast.',
    fields: [
      { id: 'd_what', label: 'What did you find?', type: 'textarea', required: true },
      { id: 'd_where', label: 'Where in the property is it?', type: 'text', required: false },
      { id: 'd_severity', label: 'How urgent is it?', type: 'select', required: false, options: ['Minor', 'Moderate', 'Urgent'] },
      { id: 'd_photos', label: 'Photos of the issue', type: 'photos', required: false },
    ],
  },
  clean: {
    title: 'Checkout clean report',
    description: 'Confirm the unit is cleaned and checked, and log any purchases or meter readings.',
    fields: [
      { id: 'c_done', label: 'Cleaned and checked everything', type: 'checkbox', required: true },
      { id: 'c_notes', label: 'Anything to flag (damage, missing items)?', type: 'textarea', required: false },
      { id: 'c_electricity', label: 'Electricity balance left on the meter', type: 'text', required: false },
      { id: 'c_purchases', label: 'Items purchased (name & cost)', type: 'textarea', required: false },
      { id: 'c_photos', label: 'Photos & proof of purchase', type: 'photos', required: false },
      { type: 'section', id: 'sec_missing', label: 'Missing items', variant: 'warn' },
      { id: 'miss_any', label: 'Is anything missing from the unit? Check the TV and aircon remotes, keys and fobs, extension cords and adaptors, linen and towels, and the kitchenware and appliances.', type: 'checkbox', required: true },
      { id: 'miss_what', label: 'What is missing, and where should it be?', type: 'textarea', required: true, showIf: ['miss_any'] },
      { id: 'miss_photo', label: 'Photo of where the missing item should be (optional)', type: 'photos', required: false, showIf: ['miss_any'] },
    ],
  },
  repair: {
    title: 'Repair report',
    description: 'For contractors: confirm the repair you completed, add photos, and request payment.',
    fields: [
      { id: 'rp_desc', label: 'Brief description of repair', type: 'textarea', required: true },
      { id: 'rp_photos', label: 'Photos of the completed repair', type: 'photos', required: false },
      { id: 'rp_invoice', label: 'Photos of invoices & purchases', type: 'photos', required: false },
      { id: 'rp_labour', label: 'Labour & call-out charge (R)', type: 'money', required: true },
      { id: 'rp_amount', label: 'Total amount to be paid (R)', type: 'money', required: true },
      { id: 'rp_pay_method', label: 'Payment method', type: 'text', required: true },
      { id: 'rp_pay_phone', label: 'E-wallet phone number', type: 'text', required: false },
      { id: 'rp_bank', label: 'Bank account details', type: 'textarea', required: false },
    ],
  },
};

function defaultTemplate(type) {
  const d = DEFAULTS[type] || { title: 'Form', description: '', fields: [] };
  return { type, title: d.title, description: d.description, fields: d.fields, active: true };
}

module.exports = { TYPES, defaultTemplate };
