// ═══════════════════════════════════════════════════════════════════
// AcquisitionOS — Hindi message catalog (mandate §19)
//
// Agreed product scope locale (MASTER-REQUIREMENTS §4.25). Every key
// in en.ts MUST have a complete, non-empty Hindi translation here;
// the parity test enforces it. Translations are standard Hindi
// (Devanagari); product terms without common Hindi equivalents
// (Dashboard, Webhook…) use their established transliteration, which is
// the accepted convention in Hindi software UIs.
// ═══════════════════════════════════════════════════════════════════

import type { MessageCatalog } from './en';

export const hi: MessageCatalog = {
  // ── App chrome ──
  'app.name': 'AcquisitionOS',
  'app.tagline': 'क्लाइंट एक्विज़िशन, ऑटोपायलट पर',

  // ── Dashboard navigation ──
  'nav.dashboard': 'डैशबोर्ड',
  'nav.leads': 'लीड्स',
  'nav.workflows': 'वर्कफ़्लो',
  'nav.autopilot': 'ऑटोपायलट',
  'nav.agents': 'एजेंट',
  'nav.messaging': 'मैसेजिंग',
  'nav.socialDrafts': 'सोशल ड्राफ़्ट',
  'nav.assistant': 'असिस्टेंट',
  'nav.insights': 'इनसाइट्स',
  'nav.deals': 'डील्स',
  'nav.competitors': 'प्रतिस्पर्धी',
  'nav.metrics': 'मेट्रिक्स',
  'nav.webhooks': 'वेबहुक',
  'nav.providerConfig': 'प्रोवाइडर कॉन्फ़िगरेशन',
  'nav.integrations': 'इंटीग्रेशन',
  'nav.plansAndCredits': 'प्लान और क्रेडिट',
  'nav.settings': 'सेटिंग्स',
  'nav.mainNavigation': 'मुख्य नेविगेशन',
  'nav.mobileNavigation': 'मोबाइल नेविगेशन',

  // ── Common actions ──
  'action.save': 'सहेजें',
  'action.cancel': 'रद्द करें',
  'action.delete': 'हटाएँ',
  'action.edit': 'संपादित करें',
  'action.create': 'बनाएँ',
  'action.close': 'बंद करें',
  'action.search': 'खोजें',
  'action.retry': 'पुनः प्रयास करें',
  'action.refresh': 'रिफ्रेश करें',
  'action.confirm': 'पुष्टि करें',
  'action.back': 'वापस',
  'action.next': 'आगे',
  'action.approve': 'स्वीकृत करें',
  'action.reject': 'अस्वीकार करें',

  // ── Common statuses / feedback ──
  'status.loading': 'लोड हो रहा है…',
  'status.saving': 'सहेजा जा रहा है…',
  'status.success': 'पूर्ण',
  'status.error': 'कुछ गड़बड़ हो गई',
  'status.empty': 'अभी कोई डेटा नहीं',
  'status.offline': 'आप ऑफ़लाइन हैं',
  'status.savedAt': '{time} पर सहेजा गया',
  'status.errorAnnouncement': 'त्रुटि: {message}',

  // ── Accessibility chrome ──
  'a11y.skipToContent': 'मुख्य सामग्री पर जाएँ',
  'a11y.openMenu': 'मेनू खोलें',
  'a11y.closeMenu': 'मेनू बंद करें',
};
