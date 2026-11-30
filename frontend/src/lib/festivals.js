/* Festival themes for the Home hero. A theme switches on automatically inside
 * its date window; `?festival=<key>` on the Home URL previews any of them
 * (e.g. /?festival=holi), and `?festival=none` turns them off.
 *
 * Fixed-date festivals repeat every year (`yearly`, MM-DD). Lunar ones move, so
 * their windows are listed per year (`ranges`, YYYY-MM-DD) — ADD NEXT YEAR'S
 * DATES when the calendar is out (Diwali 2028 ≈ 17 Oct, Holi 2028 ≈ 11 Mar). */

export const FESTIVALS = {
  diwali: {
    greet: 'Happy Diwali! 🪔',
    gradient: 'from-orange-600 via-rose-700 to-purple-900',
    ranges: [['2026-11-03', '2026-11-13'], ['2027-10-24', '2027-11-03']],
  },
  holi: {
    greet: 'Happy Holi! 🎨',
    gradient: 'from-pink-500 via-fuchsia-600 to-indigo-600',
    ranges: [['2027-03-19', '2027-03-24'], ['2028-03-08', '2028-03-13']],
  },
  christmas: {
    greet: 'Merry Christmas! 🎄',
    gradient: 'from-emerald-700 via-teal-700 to-rose-700',
    yearly: [['12-20', '12-26']],
  },
  newyear: {
    greet: 'Happy New Year! 🎆',
    gradient: 'from-indigo-800 via-violet-700 to-fuchsia-700',
    yearly: [['12-30', '12-31'], ['01-01', '01-03']],
  },
  republic: {
    greet: 'Happy Republic Day! 🇮🇳',
    gradient: 'from-orange-500 via-indigo-600 to-green-600',
    yearly: [['01-24', '01-27']],
  },
  independence: {
    greet: 'Happy Independence Day! 🇮🇳',
    gradient: 'from-orange-500 via-indigo-600 to-green-600',
    yearly: [['08-13', '08-16']],
  },
};

const pad = n => String(n).padStart(2, '0');

export function currentFestival(date = new Date(), search = window.location.search) {
  const forced = new URLSearchParams(search).get('festival');
  if (forced === 'none') return null;
  if (forced && FESTIVALS[forced]) return { key: forced, ...FESTIVALS[forced] };

  const ymd = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const md = ymd.slice(5);
  for (const [key, f] of Object.entries(FESTIVALS)) {
    if (f.ranges?.some(([a, b]) => ymd >= a && ymd <= b)) return { key, ...f };
    if (f.yearly?.some(([a, b]) => md >= a && md <= b)) return { key, ...f };
  }
  return null;
}
