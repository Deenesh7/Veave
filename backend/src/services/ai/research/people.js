/**
 * Who a person in a verified finding is: their ROLE KIND (leadership, faculty, researcher, staff, other) and their TENURE (current, former,
 * historical, unknown), each from evidence in the finding itself, never assumed.
 *
 * A founder, a first director or a director who "was" in office decades ago is not the current head, and an old publication is no proof that
 * someone holds a role today. Tenure is "current" only when the sentence says so (present tense "is the director", "current", "incumbent",
 * "serves as", or a role label on an official page: "Director: X"); with no evidence either way it is "unknown". Completeness counts only a
 * CURRENT person with a role for a "person_current" subtopic, and the writer sees the tenure next to the name.
 */
const LEADERSHIP = /\b(?:pro[-\s]?vice[-\s]?chancellor|vice[-\s]?chancellor|chancellor|deputy director|director(?:[-\s]general)?|managing director|executive director|president|vice[-\s]?president|chair(?:man|woman|person)?|registrar|dean|principal|provost|rector|chief [a-z]+ officer|ceo|cfo|coo|cto|cmo|superintendent|secretary|treasurer|trustee|governor|head of (?:the )?(?:institute|institution|organi[sz]ation|school|college|hospital|company)|vice principal)\b/i;
const FACULTY = /\b(?:professor|lecturer|faculty member|head of (?:the )?department|hod|reader|instructor|teacher)\b/i;
const RESEARCHER = /\b(?:researcher|scientist|research (?:associate|fellow|scholar)|post-?doc(?:toral)?|principal investigator)\b/i;
const STAFF = /\b(?:officer|manager|coordinator|administrator|consultant|engineer|doctor|physician|surgeon|nurse)\b/i;

const HISTORICAL = /\b(?:founder|founded by|co-?founder|first (?:director|principal|president|vice[-\s]?chancellor|chairman|dean|head)|established by|instrumental in (?:founding|establishing)|the late|pioneer)\b/i;
const FORMER = /\b(?:former(?:ly)?|ex-|past|previous(?:ly)?|erstwhile|retired|emerit(?:us|a)|served as|was (?:the |a )?(?:[a-z-]+ )?(?:director|head|president|chair\w*|dean|principal|registrar|vice[-\s]?chancellor|chancellor|professor)|until \d{4}|till \d{4}|from \d{4} to \d{4}|\(\d{4}\s*[-–]\s*\d{4}\))\b/i;
const CURRENT = /\b(?:is (?:the |our |its )?(?:current |present |new )?(?:[a-z-]+ )?(?:director|head|president|chair\w*|dean|principal|registrar|vice[-\s]?chancellor|chancellor|professor|ceo|chief)|(?:director|head|president|chair\w*|dean|principal|registrar|vice[-\s]?chancellor|chancellor|ceo) (?:of [A-Z][\w ,&'.-]{2,80} )?is\b|current(?:ly)?|present|incumbent|serves as|is serving as|heads|leads|took (?:over|charge) as|assumed (?:office|charge))\b/i;

const HONORIFIC = '(?:Professor|Prof\\.?|Dr\\.?|Mr\\.?|Mrs\\.?|Ms\\.?|Shri|Smt\\.?|Sir|Dame)';
const CAP = "[A-Z][a-zA-Z'’-]*\\.?";
/**
 * A name the shared parser misses: after a spelled-out honorific ("Professor Govindan Rangarajan is currently the Director"), or a
 * capitalised name right before "is / was (currently) the <role>". At least two name words; null otherwise.
 */
function fallbackName(text) {
  const honorific = new RegExp(`\\b(${HONORIFIC}\\s+(?:${CAP}\\s+){0,3}${CAP})`).exec(text);
  const before = new RegExp(`(?:^|[.;:]\\s+)((?:${CAP}\\s+){1,3}${CAP})\\s+(?:is|was|has been|served)\\b`).exec(text);
  const pick = honorific?.[1] || before?.[1] || '';
  const words = pick.replace(new RegExp(`^${HONORIFIC}\\s+`), '').split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.some((word) => /^(?:The|Its|Our|This|IISc)$/.test(word))) return '';
  return pick.trim();
}

/**
 * @param input { claim, fields: { name, designation, role, ... } (a typed record's fields), name }
 * @returns {{ name, role, roleKind, tenure, evidence: string[] }} or null when no person with a role is stated
 */
function classifyPerson({ claim = '', fields = {}, name = '' } = {}) {
  const text = String(claim || '').replace(/\s+/g, ' ');
  const { parsePerson } = require('./knowledgeBase');
  const parsed = parsePerson(text);
  const who = String(fields.name || name || parsed?.name || ((LEADERSHIP.test(text) || FACULTY.test(text)) ? fallbackName(text) : '') || '').trim();
  const role = String(fields.designation || fields.role || fields.position || fields.title || parsed?.designation || '').trim();
  const roleText = `${role} ${text}`;
  if (!who) return null;
  const evidence = [];
  let roleKind = 'other';
  for (const [kind, pattern] of [['leadership', LEADERSHIP], ['faculty', FACULTY], ['researcher', RESEARCHER], ['staff', STAFF]]) {
    const hit = pattern.exec(role) || pattern.exec(text);
    if (hit) { roleKind = kind; evidence.push(`role: "${hit[0]}"`); break; }
  }
  // Tenure: the strongest evidence wins (historical > former > current), so "the first director, who was ..." is never current.
  let tenure = 'unknown';
  const historical = HISTORICAL.exec(roleText);
  const former = FORMER.exec(roleText);
  const current = CURRENT.exec(roleText);
  const years = [...text.matchAll(/\b(1[6-9]\d\d|20\d\d)\b/g)].map((match) => Number(match[1]));
  const old = years.length && Math.max(...years) < new Date().getFullYear() - 40;
  if (historical) { tenure = 'historical'; evidence.push(`historical: "${historical[0]}"`); }
  else if (former) { tenure = old ? 'historical' : 'former'; evidence.push(`former: "${former[0]}"${old ? ` (only years before ${new Date().getFullYear() - 40})` : ''}`); }
  else if (current) { tenure = 'current'; evidence.push(`current: "${current[0]}"`); }
  else if (/^\s*(?:the\s+)?[A-Za-z -]{3,40}:\s/.test(text) && roleKind !== 'other' && !old) { tenure = 'current'; evidence.push('a role label on the page ("Role: Name")'); }
  else if (old) { tenure = 'historical'; evidence.push('only years more than 40 years ago'); }
  if (fields.tenure && ['current', 'former', 'historical'].includes(String(fields.tenure).toLowerCase()) && tenure === 'unknown') { tenure = String(fields.tenure).toLowerCase(); evidence.push('stated by the typing'); }
  return { name: who, role, roleKind, tenure, evidence };
}

/** A person who holds a leadership role now, on the evidence of the sentence. */
const isCurrentLeader = (person) => Boolean(person && person.roleKind === 'leadership' && person.tenure === 'current');

module.exports = { classifyPerson, isCurrentLeader };
