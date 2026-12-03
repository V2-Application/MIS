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
/* ── Store codes (03-Dec-2026) ── "HB05 ki kal kya sale hai" came out as "echbi 05 …" or "ech bi jiro
   phaiv …", which the assistant cannot match to a store. Spoken letter names and numbers are put back
   together into the code. Real codes (SLV_MIS_STORE_MASTER, 632 stores): two letters starting D / H / R
   plus two digits (HB05, DL12, RW03), or U plus three digits (U100). Only those shapes are joined, so
   ordinary words ("के 100", "is 10") are left alone. */
const LETTER_NAMES = {
  'ए': 'A', 'बी': 'B', 'सी': 'C', 'डी': 'D', 'ई': 'E', 'एफ': 'F', 'एफ़': 'F', 'जी': 'G', 'एच': 'H', 'आई': 'I',
  'जे': 'J', 'के': 'K', 'एल': 'L', 'एम': 'M', 'एन': 'N', 'ओ': 'O', 'पी': 'P', 'क्यू': 'Q', 'आर': 'R', 'एस': 'S',
  'टी': 'T', 'यू': 'U', 'वी': 'V', 'डब्ल्यू': 'W', 'डबल्यू': 'W', 'एक्स': 'X', 'वाई': 'Y', 'जेड': 'Z', 'ज़ेड': 'Z',
};
const NUMBER_WORDS = {
  'जीरो': '0', 'ज़ीरो': '0', 'वन': '1', 'टू': '2', 'थ्री': '3', 'फोर': '4', 'फ़ोर': '4', 'फाइव': '5', 'फ़ाइव': '5',
  'सिक्स': '6', 'सेवन': '7', 'एट': '8', 'एइट': '8', 'नाइन': '9',
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9',
};
const LETTER_KEYS = Object.keys(LETTER_NAMES).sort((a, b) => b.length - a.length);
// A word made only of letter names ("एचबी" -> H,B; "hb" -> H,B), else null.
function lettersOf(w) {
  // English: single letters ("h b") or a capitalised pair ("HB"); a lower-case pair is a word ("do", "he", "ho").
  if (/^[a-z]$/i.test(w) || /^[A-Z]{2}$/.test(w)) return w.toUpperCase().split('');
  const out = [];
  let rest = w;
  while (rest) {
    const k = LETTER_KEYS.find((key) => rest.startsWith(key));
    if (!k) return null;
    out.push(LETTER_NAMES[k]);
    rest = rest.slice(k.length);
  }
  return out.length ? out : null;
}
function digitsOf(w) {
  const d = w.replace(/[०-९]/g, (c) => String(DIGITS.indexOf(c)));
  if (/^\d{1,3}$/.test(d)) return d;
  return NUMBER_WORDS[w.toLowerCase()] ?? null;
}
const codeShape = (letters, digits) => {
  const l = letters.join('');
  if (l.length === 2 && /^[DHR]/.test(l) && digits.length >= 1 && digits.length <= 2) return l + digits.padStart(2, '0');
  if (l === 'U' && digits.length === 3) return l + digits;
  // One letter + one or two digits: the first letter was lost ("H B five" heard as "बी फाइव"). Kept as "B05"
  // so the server can match it against the stores ending in it. Not for letters that are also common
  // words or sounds (A, E, I, K = "के", O) - "के 10" stays as it is.
  if (l.length === 1 && /^[BCDFGHJLMNPQRSTVWXYZ]$/.test(l) && digits.length >= 1 && digits.length <= 2) return l + digits.padStart(2, '0');
  return null;
};
/** Join spoken store codes back together: "एचबी जीरो फाइव" / "h b 0 5" / "HB 5" -> "HB05". */
export function joinStoreCodes(text) {
  const toks = String(text || '').split(/\s+/).filter(Boolean);
  const out = [];
  for (let i = 0; i < toks.length;) {
    // letters: one or two tokens, two letters at most
    let letters = []; let j = i;
    while (j < toks.length && letters.length < 2) {
      const l = lettersOf(toks[j]);
      if (!l || letters.length + l.length > 2) break;
      letters = letters.concat(l); j += 1;
    }
    let digits = ''; let k = j;
    while (k < toks.length && digits.length < 3) {
      const d = digitsOf(toks[k]);
      if (d == null || digits.length + d.length > 3) break;
      digits += d; k += 1;
    }
    // also "hb05" / "HB5" written as one word
    const one = !letters.length && /^([a-z]{1,2})(\d{1,3})$/i.exec(toks[i]);
    const code = one ? codeShape(one[1].toUpperCase().split(''), one[2]) : (letters.length && digits ? codeShape(letters, digits) : null);
    if (code) { out.push(code); i = one ? i + 1 : k; } else { out.push(toks[i]); i += 1; }
  }
  return out.join(' ');
}

export function toHinglish(text) {
  const joined = joinStoreCodes(text);
  if (!/[ऀ-ॿ]/.test(joined)) return joined;
  return joined.replace(/[ऀ-ॿ]+/g, (w) => word(w)).replace('।', '.');
}
