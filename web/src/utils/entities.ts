// Key People / Key Organizations extraction for the article reader.
// These pills drive entity follows (feed tuning), so precision beats recall:
// a candidate is only kept when the text gives a real signal of what it is.
// Old rule ("any two capitalised words = person, any CAPS word = org") put
// brands in People ("Louis Vuitton"), UI chrome in People ("Quick Read") and
// job titles in Organizations ("CEO").
//
// Kept in sync with utils/entities.ts (Android).

// Words that never start or end a real name — sentence starters, UI chrome,
// calendar words, titles (handled as signals, not name parts).
const NOT_NAME = new Set([
  'January','February','March','April','May','June','July','August','September','October','November','December',
  'Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday','Today','Yesterday','Tomorrow',
  'The','This','That','These','Those','Their','Its','His','Her','Our','Your','They','We','You','He','She','It',
  'Said','Also','After','Before','During','While','When','Where','Who','What','How','Why','Which',
  'However','Meanwhile','But','And','For','From','With','Without','In','On','At','As','By','Of','If','So','Or',
  'Here','There','Now','Then','Still','Yet','Even','According','Despite','Although','Since','Until','Once',
  'Read','Quick','Watch','Listen','Share','Click','Follow','Subscribe','Download','Get','More','Latest','Top',
  'Breaking','Live','Update','Updates','Story','Stories','News','Photo','Photos','Video','Image','Credit',
  'Related','Advertisement','Sponsored','Opinion','Analysis','Explained','Exclusive','Report','Reports','Full',
  'Spokesperson','Official','Representative','Director','Secretary','General','Deputy','Chairman','Chief',
  'New','Old','Former','Senior','Junior','Acting','Current','Late','First','Last','Next','Big',
  'North','South','East','West','Central','Global','National','International',
  'Mr','Ms','Mrs','Dr','Sir','Prof','President','Minister','Prime','Premier','King','Queen','Prince','Pope',
]);

// Last word that marks an organisation ("Financial Times", "Tata Motors").
const ORG_SUFFIX = new Set([
  'Inc','Corp','Corporation','Ltd','Limited','Plc','LLC','Group','Holdings','Bank','Times','Post','Journal',
  'Media','Motors','Airlines','Airways','Capital','Partners','Ventures','Labs','Technologies','Technology',
  'Systems','Foundation','Institute','University','College','School','Ministry','Department','Agency','Council',
  'Commission','Committee','Party','Court','Parliament','Assembly','Senate','Congress','Exchange','Fund',
  'Association','Federation','Union','Company','Club','Board','Authority','Office','Service','Services',
  'Network','Studios','Pictures','Records','Energy','Pharma','Pharmaceuticals','Industries','Enterprises',
  'Securities','Insurance','Electric','Electronics','Telecom','Communications','Software','Bureau','Army',
  'Navy','Police','Reserve','Treasury','Organisation','Organization','Alliance','Front','Daily','Herald','Tribune',
]);

// Lower-case word right after a name that says "this is a company/brand".
const ORG_FOLLOW = new Set([
  'brand','brands','group','company','firm','owner','label','maker','house','shares','stock','unit',
  'subsidiary','chain','platform','startup','conglomerate','retailer','lender','bank','government',
  'newspaper','reported','estimates','accounts',
]);

// Lower-case word right before a name that says "this is a person".
const PERSON_TITLE = new Set([
  'mr','ms','mrs','dr','sir','ceo','cfo','coo','cto','chief','executive','president','minister','founder',
  'co-founder','chairman','chairwoman','chair','director','spokesperson','spokesman','spokeswoman','head',
  'boss','leader','senator','governor','judge','justice','analyst','economist','actor','author','reporter',
  'secretary','ambassador','commissioner','mayor','mp','mla','prime','general','lawyer','attorney','coach',
]);

// Verb right after a name that says "this is a person".
const PERSON_VERB = new Set([
  'said','says','told','added','wrote','argued','noted','stated','explained','announced','warned','claimed',
  'tweeted','posted','asked','replied','admitted','insisted','believes','thinks','who',
]);

// All-caps tokens that are roles, units, metrics or chrome — never orgs.
const NOT_ORG_CAPS = new Set([
  'CEO','CFO','COO','CTO','CMO','CIO','CEOS','MD','VP','SVP','EVP','PM','CM','MP','MLA','MLC','IAS','IPS',
  'GDP','GST','IPO','FPO','EPS','ETF','EBIT','EBITDA','YOY','QOQ','FY','AI','AGI','LLM','API','APP','APPS',
  'USD','INR','EUR','GBP','JPY','CNY','BPS','KM','KG','MW','GW','TV','FM','PDF','FAQ','URL','OK','DIY',
  'IST','GMT','UTC','PST','EST','EDT','PDT','CET','AM','PM','NEWS','LIVE','PHOTO','VIDEO','WATCH','READ',
  'UPDATE','BREAKING','NEW','THE','AND','FOR','ALSO','NOTE','EDITOR','SOURCE','SOURCES','PTI','ANI','IANS',
  'US','UK','EU','UAE','KSA','AU','NZ','IS','DE','FR','JP','CA','MX','BR','AR','ZA','EG',
  'SA','IR','IQ','SY','TR','PK','AF','BD','LK','MM','TH','VN','PH','ID','MY','USA','UN','ET',
]);

const titleCase = (w: string) => /^[A-Z][a-zà-ÿ'’-]{1,}$/.test(w) && !NOT_NAME.has(w);
const strip = (w: string) => w.replace(/^[^A-Za-zÀ-ÿ]+|[^A-Za-zÀ-ÿ'’-]+$/g, '').replace(/['’]s$/, '');

export function extractEntities(text: string): { people: string[]; companies: string[] } {
  if (!text) return { people: [], companies: [] };
  const raw = text.split(/\s+/).filter(Boolean);
  const words = raw.map(strip);
  const personScore = new Map<string, number>();
  const orgScore = new Map<string, number>();
  const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);

  // 1. Capitalised runs of 2-3 words: classify by surrounding signals.
  for (let i = 0; i < words.length; i++) {
    if (!titleCase(words[i]!)) continue;
    let j = i;
    while (j + 1 < words.length && j - i < 2 && titleCase(words[j + 1]!) &&
           !/[,.;:!?)]$/.test(raw[j]!)) j++;
    // "Reserve Bank of India", "Bank of America" — "of" + capitalised word.
    if (j > i && words[j + 1] === 'of' && titleCase(words[j + 2] ?? '') && !/[,.;:!?)]$/.test(raw[j]!)) j += 2;
    if (j === i) continue;
    const parts = words.slice(i, j + 1);
    const name = parts.join(' ');
    const prev = (words[i - 1] ?? '').toLowerCase();
    const next = (words[j + 1] ?? '').toLowerCase();
    const last = parts[parts.length - 1]!;

    const isOrg = ORG_SUFFIX.has(last) || ORG_FOLLOW.has(next) || prev === 'the';
    const isPerson = !isOrg && (
      PERSON_TITLE.has(prev) || PERSON_VERB.has(next) ||
      // Appositive: "Bernard Arnault, LVMH chairman, …"
      (/,$/.test(raw[j]!) && words.slice(j + 1, j + 4).some(w => PERSON_TITLE.has(w.toLowerCase()))) ||
      // Surname used on its own elsewhere ("Bertrand will…") — brands like
      // "Louis Vuitton" are always written in full.
      words.some((w, k) => w === last && words[k - 1] !== parts[parts.length - 2])
    );
    if (isOrg) bump(orgScore, name);
    else if (isPerson) bump(personScore, name);
    i = j;
  }

  // 2. Acronym orgs (LVMH, ISRO, SEBI) — skip roles, metrics, units, codes.
  words.forEach((w) => {
    if (/^[A-Z][A-Z&]{1,7}$/.test(w) && !NOT_ORG_CAPS.has(w.toUpperCase())) bump(orgScore, w);
  });

  // A name classified both ways: majority wins.
  for (const [k, v] of personScore) {
    const o = orgScore.get(k) ?? 0;
    if (o >= v) personScore.delete(k); else orgScore.delete(k);
  }
  // Drop a two-word person that's just the tail of a three-word one.
  for (const k of [...personScore.keys()]) {
    if ([...personScore.keys()].some(o => o !== k && o.endsWith(' ' + k))) personScore.delete(k);
  }

  const top = (m: Map<string, number>, n: number) =>
    [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
  return { people: top(personScore, 5), companies: top(orgScore, 5) };
}

// Cleans an AI-provided entity list: drops roles, chrome, single generic
// words and duplicates.
export function cleanEntityList(list: string[] | undefined, kind: 'people' | 'orgs'): string[] {
  const seen = new Set<string>();
  return (list ?? []).map(s => String(s ?? '').trim()).filter((s) => {
    if (s.length < 2 || s.length > 60) return false;
    const key = s.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    if (NOT_ORG_CAPS.has(s.toUpperCase()) && /^[A-Za-z]{2,6}$/.test(s)) return false;
    if (kind === 'people' && !/\s/.test(s) && NOT_NAME.has(s)) return false;
    return !/^(quick read|read more|full story|key takeaways?)$/i.test(s);
  });
}
