/* Devanagari -> Roman Hinglish, for voice input.

   Chrome's Hindi speech model (hi-IN) is the one that understands Hinglish speech, but it writes
   Devanagari - and the Command Center shows English / Hinglish only (user, 30-Oct-2026). So the
   transcript is converted here: retail and common words through a dictionary (so "सेल" becomes
   "sale", not "sel"), everything else phonetically with simple Hinglish rules ("कितनी" -> "kitni").
   It only needs to be readable and understood by the assistant - not a scholarly transliteration. */

const WORDS = {
  // retail vocabulary that Chrome spells phonetically
  'सेल': 'sale', 'सेल्स': 'sales', 'स्टॉक': 'stock', 'स्टॉक्स': 'stocks', 'प्लान': 'plan', 'प्लैन': 'plan',
  'स्टोर': 'store', 'स्टोर्स': 'stores', 'एलएफएल': 'LFL', 'एमटीडी': 'MTD', 'वाईटीडी': 'YTD', 'क्यूटीडी': 'QTD',
  'एलवाईएसपी': 'LYSP', 'लाइस्प': 'LYSP', 'जीएम': 'GM', 'पीओ': 'PO', 'डिस्काउंट': 'discount', 'मार्जिन': 'margin',
  'ग्रोथ': 'growth', 'कवर': 'cover', 'एक्सेस': 'excess', 'एक्सेस्': 'excess', 'टॉप': 'top', 'बॉटम': 'bottom',
  'रीजन': 'region', 'रीजंस': 'regions', 'ज़ोन': 'zone', 'जोन': 'zone', 'ईस्ट': 'East', 'नॉर्थ': 'North',
  'डिवीजन': 'division', 'डिवीज़न': 'division', 'कैटेगरी': 'category', 'सेगमेंट': 'segment', 'मेंस': 'Mens',
  'लेडीज़': 'Ladies', 'लेडीज': 'Ladies', 'किड्स': 'Kids', 'रिपोर्ट': 'report', 'डेटा': 'data', 'डाटा': 'data',
  'टारगेट': 'target', 'बजट': 'budget', 'परसेंट': 'percent', 'प्रतिशत': 'percent', 'करोड़': 'crore', 'लाख': 'lakh',
  'मंथ': 'month', 'वीक': 'week', 'ईयर': 'year', 'लास्ट': 'last', 'यस्टरडे': 'yesterday', 'टुडे': 'today',
  'एक्शन': 'action', 'इनसाइट': 'insight', 'फाइल': 'file', 'एक्सेल': 'Excel', 'शीट': 'sheet', 'सबसे': 'sabse',
  // English words people use when asking the MIS (03-Dec-2026: these came out letter-by-letter, e.g. "sho")
  'शो': 'show', 'कंपेयर': 'compare', 'कंपेयरिंग': 'comparing', 'कंपैरिजन': 'comparison', 'टोटल': 'total',
  'एवरेज': 'average', 'ट्रेंड': 'trend', 'प्रॉफिट': 'profit', 'रेवेन्यू': 'revenue', 'वैल्यू': 'value',
  'क्वांटिटी': 'quantity', 'आर्टिकल': 'article', 'आर्टिकल्स': 'articles', 'ब्रांड': 'brand', 'ब्रांड्स': 'brands',
  'एरिया': 'area', 'सिटी': 'city', 'स्टेट': 'state', 'ब्रांच': 'branch', 'हाईएस्ट': 'highest', 'लोएस्ट': 'lowest',
  'बेस्ट': 'best', 'वर्स्ट': 'worst', 'परफॉर्मेंस': 'performance', 'परफॉर्मिंग': 'performing', 'वाइज': 'wise',
  'वाइज़': 'wise', 'बाय': 'by', 'डे': 'day', 'डेज': 'days', 'वीकली': 'weekly', 'मंथली': 'monthly', 'डेली': 'daily',
  'कल': 'kal', 'आज': 'aaj', 'पिछले': 'pichhle', 'पिछला': 'pichhla', 'इस': 'is', 'महीने': 'mahine', 'हफ्ते': 'hafte',
  'जनवरी': 'January', 'फरवरी': 'February', 'मार्च': 'March', 'अप्रैल': 'April', 'मई': 'May', 'जून': 'June',
  'जुलाई': 'July', 'अगस्त': 'August', 'सितंबर': 'September', 'अक्टूबर': 'October', 'नवंबर': 'November', 'दिसंबर': 'December',
  'फुटफॉल': 'footfall', 'कन्वर्जन': 'conversion', 'बिल': 'bill', 'बिल्स': 'bills', 'एटीवी': 'ATV', 'एएसपी': 'ASP',
  'इन्वेंटरी': 'inventory', 'एजिंग': 'ageing', 'सेल-थ्रू': 'sell-through', 'रिटर्न': 'return', 'रिटर्न्स': 'returns',
  // common Hindi words whose Hinglish spelling the phonetic rules would miss
  'में': 'mein', 'है': 'hai', 'हैं': 'hain', 'नहीं': 'nahi', 'क्यों': 'kyon', 'क्या': 'kya', 'कौन': 'kaun',
  'कौनसा': 'kaunsa', 'कौनसे': 'kaunse', 'ज़्यादा': 'zyada', 'ज्यादा': 'zyada', 'यह': 'yeh', 'वह': 'woh',
  'और': 'aur', 'कहाँ': 'kahan', 'कहां': 'kahan', 'दिखाओ': 'dikhao', 'बताओ': 'batao', 'बताइए': 'bataiye',
}

const CONS = {
  'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'n', 'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'n',
  'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n', 'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
  'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm', 'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 'sh',
  'ष': 'sh', 'स': 's', 'ह': 'h',
};
const NUKTA = { 'क': 'q', 'ख': 'kh', 'ग': 'g', 'ज': 'z', 'ड': 'r', 'ढ': 'rh', 'फ': 'f' };
const VOWELS = { 'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au', 'ऋ': 'ri', 'ऑ': 'o' };
const MATRAS = { 'ा': 'a', 'ि': 'i', 'ी': 'i', 'ु': 'u', 'ू': 'u', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ृ': 'ri', 'ॉ': 'o' };
const DIGITS = '०१२३४५६७८९';
const VIRAMA = '्';
const NUKTA_MARK = '़';

function word(w) {
  if (WORDS[w]) return WORDS[w];
  // tokens: one per consonant (with its vowel) or independent vowel
  const syl = [];
  for (let i = 0; i < w.length; i += 1) {
    const ch = w[i];
    if (CONS[ch]) {
      let c = CONS[ch];
      if (w[i + 1] === NUKTA_MARK) { c = NUKTA[ch] || c; i += 1; }
      let v = 'a'; let explicit = false;
      const nx = w[i + 1];
      if (nx === VIRAMA) { v = ''; explicit = true; i += 1; }
      else if (MATRAS[nx]) { v = MATRAS[nx]; explicit = true; i += 1; }
      syl.push({ c, v, explicit });
    } else if (VOWELS[ch]) {
      syl.push({ c: '', v: VOWELS[ch], explicit: true });
    } else if (ch === 'ं' || ch === 'ँ') {
      if (syl.length) syl[syl.length - 1].v += 'n';
    } else if (ch === 'ः') {
      if (syl.length) syl[syl.length - 1].v += 'h';
    } else if (DIGITS.includes(ch)) {
      syl.push({ c: String(DIGITS.indexOf(ch)), v: '', explicit: true });
    } else {
      syl.push({ c: ch, v: '', explicit: true });
    }
  }
  // Hinglish schwa deletion: drop an inherent "a" at the end of the word, and in the middle when it sits
  // between a vowel and a consonant that carries its own vowel ("ki-ta-ni" -> "kitni").
  for (let k = 0; k < syl.length; k += 1) {
    const s = syl[k];
    if (s.explicit || s.v !== 'a' || !s.c) continue;
    const last = k === syl.length - 1;
    const prevVowel = k > 0 && syl[k - 1].v;
    const nextHasVowel = syl[k + 1] && syl[k + 1].c && syl[k + 1].v;
    if ((last && k > 0) || (prevVowel && nextHasVowel && syl[k + 1].explicit)) s.v = '';
  }
  return syl.map((s) => s.c + s.v).join('');
}

/** Convert any Devanagari in `text` to Roman Hinglish; anything already in Roman passes through. */
export function toHinglish(text) {
  if (!/[ऀ-ॿ]/.test(text || '')) return text || '';
  return String(text).replace(/[ऀ-ॿ]+/g, (w) => word(w)).replace('।', '.');
}
