// Light moderation for public text (chat messages, nicknames). Goal: keep the
// live rooms friendly without a moderation team. It masks slurs and direct
// insults in chat and refuses them in nicknames. Everyday swearing is left
// alone on purpose: this is a casual community.

const INSULTS = [
  "puta", "puto", "putos", "putas", "hijueputa", "hijodeputa", "pendejo", "pendeja", "maricon", "marica",
  "conchatumadre", "concha tu madre", "malparido", "gonorrea", "chupapinga", "nazi", "negro de mierda",
  "fucker", "motherfucker", "bitch", "nigger", "nigga", "faggot", "cunt", "dick", "suckmydick", "pussy", "whore", "slut",
];

const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s" };

/** Lowercase, strip accents and undo the usual letter swaps. */
function fold(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[013457@$]/g, (c) => LEET[c] ?? c);
}

const escaped = INSULTS.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+"));
const WORD_RE = new RegExp(`(^|[^a-z])(${escaped.join("|")})(?=$|[^a-z])`, "g");

export function isOffensive(text: string): boolean {
  const f = fold(text);
  WORD_RE.lastIndex = 0;
  return WORD_RE.test(f) || /suckmydick|hijodeputa|conchatumadre/.test(f.replace(/[^a-z]/g, ""));
}

/** Replace insults with asterisks, keeping the message length. */
export function maskOffensive(text: string): string {
  const f = fold(text);
  if (f.length !== text.length) return isOffensive(text) ? "***" : text;
  let out = "";
  let last = 0;
  WORD_RE.lastIndex = 0;
  for (let m = WORD_RE.exec(f); m; m = WORD_RE.exec(f)) {
    const start = m.index + m[1].length;
    out += text.slice(last, start) + "*".repeat(m[2].length);
    last = start + m[2].length;
  }
  return out + text.slice(last);
}

/** Links in a public prize chat are almost always scams ("claim here"). */
export function hasForeignLink(text: string): boolean {
  const links = text.toLowerCase().match(/(?:https?:\/\/|www\.)[^\s]+|\b[a-z0-9-]+\.(?:com|net|org|io|gg|xyz|cc|me|ly|ru|top|shop|link|site|online|app|pe|mx|co|cl|ar)\b[^\s]*/g) ?? [];
  return links.some((l) => !/^(?:https?:\/\/)?(?:www\.)?qori\.cc(?:[/?#]|$)/.test(l));
}

/** Trim and drop control, zero-width and direction-override characters that
 * are used to impersonate others or break the layout. */
export function cleanText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, " ").replace(/\s+/g, " ").trim();
}
