import { estimateTokens, LlmChatRequest, LlmChatResponse, LlmMessage, LlmProvider, LlmToolCall } from './llm.types';

/** Kept for tests / internal logs — not appended to user-facing answers. */
export const MOCK_NOTE = {
  en: '(Demo answer built from app data without an AI model.)',
  hi: '(डेमो उत्तर: बिना AI मॉडल के ऐप डेटा से बनाया गया।)',
} as const;

/** Map common Devanagari / chip phrases to Latin so the planner + player guess work. */
const ASK_ALIASES: Array<[RegExp, string]> = [
  [/विराट\s*कोहली/gi, 'Virat Kohli'],
  [/रोहित\s*शर्मा/gi, 'Rohit Sharma'],
  [/जसप्रीत\s*बुमराह/gi, 'Jasprit Bumrah'],
  [/के\.?\s*एल\.?\s*राहुल|केएल\s*राहुल/gi, 'KL Rahul'],
  [/\bविराट\b/gi, 'Virat'],
  [/\bकोहली\b/gi, 'Kohli'],
  [/\bरोहित\b/gi, 'Rohit'],
  [/\bबुमराह\b/gi, 'Bumrah'],
  [/ऑरेंज\s*कैप|ओरेंज\s*कैप/gi, 'orange cap'],
  [/पर्पल\s*कैप|परपल\s*कैप/gi, 'purple cap'],
  [/सबसे\s*ज्यादा\s*विकेट/gi, 'most wickets'],
  [/सबसे\s*ज्यादा\s*रन/gi, 'most runs'],
  [/कितने\s*शतक|शतक\s*लगाए|शतक\s*मारे/gi, 'how many hundreds'],
  [/\bशतक\b/gi, 'hundred'],
];

/** Normalize Hindi chips / names before planning (does not change reply language). */
export function normalizeAskQuestion(question: string): string {
  let out = question;
  for (const [re, rep] of ASK_ALIASES) out = out.replace(re, rep);
  // Dotted Hinglish: "3.december.ka.top.plaer" → spaces; keep decimal overs (6.4).
  out = out.replace(/(\d)\.([A-Za-z])/g, '$1 $2').replace(/([A-Za-z])\.(\d)/g, '$1 $2').replace(/([A-Za-z])\.([A-Za-z])/g, '$1 $2');
  out = out.replace(/\bplaer\b/gi, 'player').replace(/\bteem\b/gi, 'team').replace(/\bbanam\b/gi, 'vs');
  // Trailing "match win....?" / ellipsis — keep decimal overs intact.
  out = out.replace(/[.?!,;:…]+$/g, '').trim();
  // Typos / jammed vs: "india vssl", "indvssl", "shrilanka".
  out = out
    .replace(/\bshrilanka\b/gi, 'sri lanka')
    .replace(/\bsri[\s\-]*lanka\b/gi, 'sri lanka')
    .replace(/\bvssl\b/gi, 'vs sl')
    .replace(/\bvsind\b/gi, 'vs ind')
    .replace(/\b([a-z]{2,12})vs([a-z]{2,12})\b/gi, '$1 vs $2');
  // WBBL-style codes users type with spaces/commas: "PS W", "PS,w", "BH-W".
  out = out
    .replace(/\bps[\s,\-]*w\b/gi, 'PS-W')
    .replace(/\bbh[\s,\-]*w\b/gi, 'BH-W')
    .replace(/\bpc[\s,\-]*w\b/gi, 'PS-W')
    .replace(/\bpsw\b/gi, 'PS-W')
    .replace(/\bbhw\b/gi, 'BH-W');
  return out.replace(/\s+/g, ' ').trim();
}

/**
 * Classifier sometimes puts format ("ODI") in `event`. That must never filter by event_name.
 * Returns cleaned event + format (format wins if both were set).
 */
export function sanitizeArchiveEvent(
  event: string | null | undefined,
  format: 'T20' | 'ODI' | 'Test' | null | undefined = null,
): { event: string | null; format: 'T20' | 'ODI' | 'Test' | null } {
  const f = format ?? null;
  if (!event || typeof event !== 'string') return { event: null, format: f };
  const e = event.trim();
  if (!e) return { event: null, format: f };
  if (/^(odi|one[\s-]?day|one[\s-]?dayers?)$/i.test(e)) return { event: null, format: f ?? 'ODI' };
  if (/^(t20|t20i|it20)$/i.test(e)) return { event: null, format: f ?? 'T20' };
  if (/^(tests?)$/i.test(e)) return { event: null, format: f ?? 'Test' };
  // "International" is a career scope (Test/ODI/T20I), not a Cricsheet event name
  // (event LIKE '%International%' wrongly hits "Carlton Mid One-Day International Tri-Series").
  if (/^internationals?$/i.test(e)) return { event: null, format: f };
  return { event: e, format: f };
}

const RUNS_THEN_OVERS = /(\d{1,4})\s*(?:runs?|रन)\D{0,24}?(\d{1,3}(?:\.[0-5])?)\s*(overs?|balls?|ओवर|गेंद)/i;
const OVERS_THEN_RUNS = /(\d{1,3}(?:\.[0-5])?)\s*(overs?|balls?|ओवर|गेंद)\D{0,24}?(\d{1,4})\s*(?:runs?|रन)/i;

function rateQuestion(question: string): { runs: number; amount: string; unit: string } | null {
  const a = RUNS_THEN_OVERS.exec(question);
  if (a) return { runs: Number(a[1]), amount: a[2], unit: a[3] };
  const b = OVERS_THEN_RUNS.exec(question);
  return b ? { runs: Number(b[3]), amount: b[1], unit: b[2] } : null;
}
const SCORECARD_WORDS = /scorecard|batting|bowling|top scorer|highest|wickets? taken|स्कोरकार्ड|बल्लेबाज|गेंदबाज/i;
const BATTER_WORDS = /current batter|batter(?:s)? performing|batsman|how is .+ batting|on strike|creases?|कैसे\s*खेल|बल्लेबाज/i;
const COMMENTARY_WORDS = /last (?:over|ball)|recent|commentary|just happened|कमेंट्री|पिछल|आखिरी/i;
const HEAD_TO_HEAD_WORDS =
  /head[\s\-]?to[\s\-]?head|h2h|record (?:against|vs)|आमने[\s\-]?सामने|हेड[\s\-]*टू[\s\-]*हेड|हेडटूहैड|हेड\s*टू\s*हेड/i;
const VENUE_WORDS = /venue|ground|stadium|pitch|मैदान|पिच|स्टेडियम/i;
/** Pitch/weather for THIS match (cricket) — not city weather like "weather in Paris". */
const PITCH_CONDITION_WORDS =
  /pitch\s*condition|pitch\s*report|pitch\s*(?:kais[ae]|kaisa|kya)|is\s+(?:the\s+)?pitch|this\s+pitch|on\s+(?:this\s+)?pitch|good\s+for\s+(?:batting|bowling)|batting\s+(?:easy|hard).*pitch|bowling\s+(?:easy|hard).*pitch|weather\s+(?:for|affect|of)\s+(?:today'?s?\s+)?match|weather\s+condition(?:s)?\s+(?:for|of)\s+(?:the\s+|today'?s?\s+)?match|dew\s+(?:factor|help)|पिच\s*(?:कैसी|कैसा|कंडीशन|रिपोर्ट)|मैदान\s*(?:कैसा|कंडीशन)|आज\s*(?:के\s*)?मैच\s*(?:की\s*)?(?:पिच|वेदर|मौसम)/i;
const REQUIRED_RATE_LIVE =
  /runs?\s*per\s*over|required\s*(?:run\s*)?rate|\brrr\b|need(?:s)?\s+(?:to\s+)?(?:score|get|make|win)|how\s+many\s+runs?.{0,40}\bneed(?:s)?(?:\s+to\s+win)?|runs?.{0,24}need(?:s)?\s+to\s+win|kitn[ae]\s+runs?.{0,24}(?:chahiye|jeet)|कितने\s*रन\s*प्रति\s*ओवर|जीतने\s*के\s*लिए\s*कितने|कितने\s*रन\s*(?:चाहिए|बाकी)/i;
const PLAYER_HISTORY_WORDS =
  /career|record|stats|statistics|average|strike rate|centur(?:y|ies)|hundreds?|\b100s?\b|\b50s?\b|fifties|wickets?|bowling|economy|how many|\bruns?\b|internationals?|करियर|रिकॉर्ड|आंकड़े|औसत|शतक|विकेट|गेंदबाज|\bरन\b/i;
/** Tournament fragments (Latin + Hindi + common typos like "word cup"). */
const EVENT_WORDS =
  /t20\s*wor[ld]d?\s*cup|t20\s*word\s*cup|world\s*t20|world\s*cup|word\s*cup|\bwc\b|asia\s*cup|champions\s*trophy|ashes|\bipl\b|\bip\b(?=\s*\d{4})|आयपीएल|आईपीएल|आई\s*पी\s*एल|विश्व\s*कप|टी\s*20\s*विश्व|टी20\s*विश्व/i;
const EVENT_WINNER_WORDS =
  /who\s+won|who\s+win|which\s+team\s+won|winner\s+of|won\s+the|how\s+win|who\s+lifted|champion\s+of|ipl\s+\d{4}\s+title|title\b|runner[\s-]?up|result\s+of\s+(?:the\s+)?(?:\d{4}\s+)?|final\s+result|(?:world\s*cup|ipl|champions\s*trophy).{0,40}final|जीता|विजेता|कौन\s*जीत|kon\s+jit[ae]?|kaun\s+jit[ae]?|koun\s+jit[ae]?|jeet[ae]?\s*(?:tha|thi)?|jitaya/i;
const EVENT_LEADER_RUNS =
  /most\s+runs?|top\s+scorer|highest\s+runs?|orange\s*cap|hit\s+the\s+most\s+run|कौन\s*ने\s*सबसे\s*ज्यादा\s*रन|सर्वाधिक\s*रन|ऑरेंज\s*कैप|ओरेंज\s*कैप|सबसे\s*ज्यादा\s*रन/i;
const EVENT_LEADER_WICKETS =
  /most\s+wickets?|top\s+wicket|purple\s*cap|take\s+the\s+most\s+wicket|कौन\s*ने\s*सबसे\s*ज्यादा\s*विकेट|सर्वाधिक\s*विकेट|पर्पल\s*कैप|परपल\s*कैप|सबसे\s*ज्यादा\s*विकेट/i;
const EVENT_LEADER_CONCEDED =
  /most\s+runs?\s+conceded|most\s+(?:runs?\s+)?given|runs?\s+conceded|सबसे\s*ज्यादा\s*रन\s*दिए/i;
const EVENT_LEADER_SIXES = /most\s+sixes?|hit\s+the\s+most\s+six|सर्वाधिक\s*छक्के|सबसे\s*ज्यादा\s*छक्के/i;
const EVENT_LEADER_FOURS = /most\s+fours?|hit\s+the\s+most\s+four|सर्वाधिक\s*चौके|सबसे\s*ज्यादा\s*चौके/i;
const EVENT_LEADER_HUNDREDS =
  /most\s+hundreds?|most\s+centur(?:y|ies)|hit\s+the\s+most\s+hundred|who\s+hit\s+the\s+most\s+hundred|सर्वाधिक\s*शतक|सबसे\s*ज्यादा\s*शतक/i;
const EVENT_EXTREMES_WORDS =
  /highest\s+(?:team\s+)?total|lowest\s+(?:team\s+)?total|biggest\s+winn(?:ing)?\s+margin|smallest\s+margin|highest\s+successful\s+chase/i;
const EVENT_MATCH_WORDS =
  /(?:result|score|target|winning\s+margin|margin)\s+.*(?:vs\.?|versus|against)|(?:vs\.?|versus|against).*(?:result|score|target|margin)|what\s+score\s+did|how\s+many\s+overs\s+did\s+.+\s+take\s+to\s+chase/i;
const EVENT_STANDINGS_WORDS =
  /points?\s*table|league\s*table|standings?|topped\s+the\s+(?:league\s+)?table|how\s+many\s+(?:matches?\s+)?(?:did\s+)?.+\s+win|how\s+many\s+points|net\s*run\s*rate|\bnrr\b|qualify(?:ied)?\s+for\s+(?:the\s+)?playoffs?|पॉइंट(?:्स)?\s*टेबल/i;
const EVENT_AWARDS_WORDS =
  /player\s+of\s+the\s+(?:match|tournament)|most\s+player\s+of\s+the\s+match|potm|\bpot\b|मैन\s*ऑफ\s*द\s*मैच|प्लेयर\s*ऑफ\s*द\s*टूर्नामेंट/i;
/** Most IPL / tournament titles (team trophies). Typos: tital, titel. */
const EVENT_TITLES_WORDS =
  /most\s+(?:ipl\s+)?(?:titles?|titals?|titels?|troph(?:y|ies)|finals?)|how\s+many\s+times?.{0,40}won|won\s+the\s+(?:most\s+)?ipl|how\s+many\s+(?:ipl\s+)?(?:titles?|trophies)|reached\s+the\s+most.{0,20}finals?|sabse\s+(?:zyada|jyaada)\s+(?:title|trophy|final)|सबसे\s*(?:ज्यादा|अधिक)\s*(?:टाइटल|ट्रॉफी|फाइनल)|which\s+(?:team|player)\s+.*(?:most|sabse).*(?:title|tital|trophy|final)|(?:title|tital|trophy)\s+(?:kitne|kon|kaun)/i;
/** Live chase status: current target + required rate (not "mil sakata" / projected finish). */
const LIVE_TARGET_STATUS_WORDS =
  /target\s+kitn[aei]?(?:\s+(?:mila|hai|kya))?(?!\s+mil\s+sakat)|(?:kitn[ae]\s+)?target\s+(?:mila|hai)\b|run\s*rate\s+(?:kya\s+)?chahiye|required\s*run\s*rate|\brrr\b|कितना\s*टारगेट|टारगेट\s*कितना/i;
/** "same answer English me bata" / Hindi — re-answer in the other language (no chat memory). */
const LANGUAGE_SWITCH_EN =
  /same\s+answer.{0,20}english|english\s+me\s+(?:bata|bolo|do)|in\s+english(?:\s+please)?|अंग्रेजी\s*में|english\s*mein/i;
const LANGUAGE_SWITCH_HI =
  /same\s+answer.{0,20}hindi|hindi\s+me\s+(?:bata|bolo|do)|in\s+hindi(?:\s+please)?|सरल\s*हिंदी|हिंदी\s*में|hindi\s*mein/i;
/** Tester / meta bank lines — not real user cricket asks. */
const TESTER_META_ASK =
  /^ask\s+(?:for|the|a|about)\b|^ask\s+the\s+same\s+question|^give\s+a\s+player'?s\s+best\s+and\s+worst|^compare\s+a\s+player'?s\s+performance\s+against/i;
const EVENT_PHASE_WORDS =
  /powerplay|death[\s-]?overs?|middle[\s-]?overs?|phase|best\s+(?:batting|bowling)\s+performance|which\s+(?:team|batter|bowler)\s+had\s+the\s+best/i;
/** Family / personal bio — not cricket archive stats; leave for DeepSeek gap-fill. */
const PERSONAL_BIO_WORDS =
  /\b(?:child|children|son|daughter|wife|husband|spouse|birthday|born|age|family|baccha|bachcha|beta|beti|patni|pati|बीवी|बेटा|बेटी|बच्चे|पत्नी|शादी)\b|child(?:ren)?\s*(?:ka|ke|ki)?\s*naam|wife(?:'?s)?\s*name|son(?:'?s)?\s*name/i;
const TOSS_WORDS =
  /\btoss\b|टॉस|toss\s+kon|kon\s+.*\btoss|toss\s+jit|jit\s+.*\btoss|who\s+(?:will\s+)?win\s+the\s+toss|toss\s+kon\s+jit|how\s+win\s+toss/i;
const WIN_PROB_WORDS =
  /win\s*chance|win\s*prob|probability|who\s+will\s+win|who\s+wins|who\s+win\s+(?:the\s+|this\s+)?match|who\s+do\s+you\s+think\s+will\s+win|what\s+do\s+you\s+think\s+who\s+win|can they chase|chase this|likely to win|match\s+win\b|match\s+winner|winner\s+of\s+(?:this\s+|the\s+)?match|match\s+kon\s+(?:jit|jeet|win)|(?:kon|kaun|koun)\s+(?:win|jeet)|(?:jeet|jit|win)\s+sak(?:ta|ti|te|ega)|win\s+hoga|kon\s+jit\s+sakt|jit\s+sakt[ae]|favourites?|की\s*जीत\s*संभावना|जीत(?:ने)?\s*की\s*संभावना|जीत\s*संभावना|कौन\s*जीतेगा|मैच\s*कौन\s*जीत|मैच\s*विन|विन\s*होगा|कौन\s*जीत\s*सक|कोन\s*जित|कौन\s*जित|(?:^|\b)(?:kon|kaun|koun|कोन|कौन)\s+(?:(?:team|match|मैच|टीम)\s+)?(?:jit|jitega|jeetega|jeete?ga|jeet(?:ega)?|win|जितेगा|जीतेगा|जितने|जीतने)|(?:team|match|मैच|टीम)\s+(?:kon|kaun|कोन|कौन)\s+(?:jit|jitega|jeet|jeetega|win|जीत|जित)|jeet\s*rh[aei]|jitne\s+wala|jeetne\s+wala|aaj\s+(?:ka\s+)?(?:match\s+)?(?:kon|kaun|prediction)|(?:match\s+)?prediction\s+(?:do|de|bata|to\s+de)|ismein\s+(?:kaun|kon)\s+(?:jit|jeet|win)|yah\s+match.{0,20}(?:jit|jeet|win)|kaun\s+jitega|kon\s+jitega|कोन\s+जितेगा|कौन\s+जितेगा/i;

/** Chip-style "win chance / जीत संभावना" — favoured team name only (not score dump). */
const PURE_WIN_CHANCE_ASK =
  /win\s*chance|win\s*prob(?:ability)?|की\s*जीत\s*संभावना|जीत(?:ने)?\s*की\s*संभावना|जीत\s*संभावना/i;
/** "Which team is in a strong position / who is winning" — same: one team name only. */
const STRONG_SIDE_NAME_ASK =
  /strong\s+position|good\s+position|dominant\s+position|who\s+(?:is\s+)?winning|winning\s+this\s+match|मजबूत\s*स्थिति|(?:kaun|koun|कौन)\s*si\s*team\s*mazboot|कौन\s*सी\s*टीम\s*मजबूत/i;
/** "Target chase ho sakata / run ho sakate kya" — AllCric-style chase outlook (not dry target line). */
const CHASE_POSSIBLE_WORDS =
  /(?:target\s+)?chase\s+ho\s+saka?t[aei]?|chase\s+(?:ho\s+)?saka?t[aei]?|kya\s+chase|can\s+(?:they|we)\s+chase|chase\s+possible|possible\s+to\s+chase|run\s+ho\s+saka?t[aei]?|runs?\s+ho\s+saka?t[aei]?|ban\s+jayega\s+kya|chase\s+kar\s+saka?t[aei]?|kya\s+ban\s+saka?t[aei]?|possible\s+hai\s+kya|mushkil\s+hai\s+kya/i;
/** "match kon jeet sakta / jeetega" — win outlook, not a chase-status dump. */
const WHO_CAN_WIN_ASK =
  /(?:match|मैच).{0,16}(?:kon|kaun|कौन).{0,12}(?:jeet|jit|win|जीत)|(?:kon|kaun|कौन)\s+(?:jeet|jit|win)\s+sak|(?:jeet|jit|win)\s+sak(?:ta|ti|te)|match\s+kon\s+jeetega|कौन\s*जीत\s*सक/i;
/** Who-wins / win-chance (not chase outlook) — load win% only, never a score dump. */
function wantsMatchWinOutlook(q: string): boolean {
  if (CHASE_POSSIBLE_WORDS.test(q) && !WHO_CAN_WIN_ASK.test(q)) return false;
  return (
    WHO_CAN_WIN_ASK.test(q) ||
    WIN_PROB_WORDS.test(q) ||
    PURE_WIN_CHANCE_ASK.test(q) ||
    STRONG_SIDE_NAME_ASK.test(q)
  );
}
function isChaseInningsWin(data: Record<string, unknown>): boolean {
  const n = Number(data.currentInning);
  if (Number.isFinite(n) && n >= 2) return true;
  return data.chaseActive === true;
}
/** 2nd innings / chase / strong-position → favoured name; 1st innings who-win → both %. */
function wantsFavouredTeamNameOnly(q: string, data?: Record<string, unknown>): boolean {
  if (STRONG_SIDE_NAME_ASK.test(q)) return true;
  if (!wantsMatchWinOutlook(q)) return false;
  return data ? isChaseInningsWin(data) : false;
}
/** Hinglish / English: "next wicket kb hogi" — live match, never player-history name guess. */
const NEXT_WICKET_WORDS =
  /next\s+wicket|wicket\s+(?:kab|kb)\s+hog|kab\s+(?:wicket|out)|kb\s+(?:wicket|out)|when\s+(?:will\s+)?(?:the\s+)?next\s+wicket|अगला\s*विकेट|विकेट\s*कब/i;
const PROJECT_SCORE_WORDS =
  /project(?:ed)?\s*score|projected\s*total|final\s*score\s*predict|innings\s*total|what\s+score\s+might|score\s+might|lamba\s+score|lamb[aei]\s+score|bada\s+score|final\s+total|reach\s+in\s+\d+\s*overs?|in\s+(?:the\s+)?(?:full\s+)?(?:50|20)\s*overs?|(?:kitn[ae]|kya)\s+score|(?:full\s+)?innings\s*me\s*kitn|(?:nikal|bana)\s*sakat.*(?:50|20)\s*overs?|(?:50|20)\s*overs?.*(?:nikal|bana)\s*sakat|kitn[aei]\s*(?:run|runs|रन).{0,20}(?:mareg[aei]|baneg[aei]|banenge|kareg[aei]|karengi|nikaleg[aei]|nikalegi)|(?:run|runs|रन)\s*(?:mareg[aei]|baneg[aei]|banenge|kareg[aei])|अनुमानित\s*स्कोर|कितना\s*स्कोर|कितने\s*रन|लंबा\s*स्कोर|बड़ा\s*स्कोर/i;
/** "10 over me kitne run banege" / pehle N — first-N of THIS innings (not full innings project_score). */
const FIRST_N_RUNS_ASK =
  /(?:first|pehle|pahale|pehla|पहले)\s*\d{1,3}\s*overs?|(?:\d{1,3})\s*overs?\s*(?:me|mein|में)\s*(?:kitn[ae]|kitna|कितने).{0,24}(?:run|रन|bane|bana|banenge|banaye|nikal|paye|payegi)|(?:kitn[ae]|kitna|कितने)\s*(?:run|रन).{0,16}(?:first|pehle|पहले|\d{1,3}\s*overs?)|\d{1,3}\s*over(?:s)?\s*(?:me|mein|में)\s*(?:kitn[ae]|kitna)/i;
/** Target / "kitna target" — 1st innings → project_score; chase → get_match. Never invent score+1 as the official target. */
const TARGET_WORDS =
  /\btarget\b|लक्ष्य|kitn[ae]\s+(?:ka\s+)?target|target\s+kitn|target\s+might|might\s+.+\s+set|set\s+(?:a\s+)?target|mil\s+sakat|de\s+shakt|दे\s*सक|जीतने\s*के\s*लिए|jeetne\s*ke\s*liye/i;
/** "Kitane over me target complete" — chase finish timing from ballsRemaining, not Latiyal session tip. */
const CHASE_FINISH_WORDS =
  /(?:kitn[ae]|kab|kb|how\s+many|kitni)\s+overs?\s+me\s+target|target\s+(?:compl[ea]te|complate|pura|finish|ho\s+sakat)|chase\s+(?:compl[ea]te|complate|finish)|over\s+me\s+(?:chase|target)\s+(?:compl[ea]te|complate|pura)|jitn[ae]\s+over.*target|target.*(?:kitn[ae]|over).*?(?:compl[ea]te|complate|pura|ho)|kab\s+chase|when\s+(?:will\s+)?(?:they\s+)?(?:chase|finish|complete)\s+(?:the\s+)?target/i;
const NEXT_OVERS_WORDS =
  /(?:next|coming|agle|agli)\s*\d+\s*overs?|runs?\s+in\s+(?:the\s+)?next\s+\d+\s*overs?|how\s+many\s+runs?\s+in\s+(?:the\s+)?next|अगले\s*\d+\s*ओवर/i;
const NEXT_BALLS_WORDS =
  /(?:next|coming|agle|agli)\s*\d+\s*balls?|runs?\s+in\s+(?:the\s+)?next\s+\d+\s*balls?|अगले\s*\d+\s*गेंद/i;
/** First N overs / powerplay of THIS innings — live over history, never archive or "next overs". */
const FIRST_OVERS_WORDS =
  /(?:first|pehle|pahale|pehla|starting|opening|initial)\s*\d{0,2}\s*overs?|(?:in\s+)?(?:the\s+)?first\s+(?:power\s*play|powerplay)|power\s*play|powerplay|पहले\s*\d*|पावर\s*प्ले|shuruati\s*\d*\s*over/i;
/** Runs in the last N overs of THIS live innings (not archive). */
const LAST_OVERS_WORDS =
  /(?:last|previous|past|recent)\s*\d{1,2}\s*overs?|runs?\s+(?:were\s+|was\s+)?scored\s+in\s+the\s+last|last\s+\d{1,2}\s*overs?\s+(?:go|went|score)|पिछले\s*\d*\s*ओवर/i;
/** Overs / balls left in the live innings. */
const OVERS_LEFT_WORDS =
  /overs?\s+(?:are\s+|is\s+)?left|how\s+many\s+overs?\s+(?:are\s+|is\s+)?left|balls?\s+(?:are\s+|is\s+)?left|remaining\s+overs?|innings\s+left|ओवर\s*(?:बचे|बची|बाकी)|कितने\s*ओवर\s*(?:बचे|बाकी)/i;
/** Soft match-state / conditions asks — answer from live score, not archive. */
const MATCH_POSITION_WORDS =
  /strong\s+position|winning\s+this\s+match|who\s+(?:is\s+)?winning|dew\s+(?:help|factor)|will\s+dew|batting\s+second|good\s+position|dominant\s+position|pressure\s+on|इस\s*टीम|मजबूत\s*स्थिति|ओस/i;
/** Fantasy rules meta (WK count / points) — curated answers, not XI picks. */
const FANTASY_RULES_WORDS =
  /wicketkeepers?\s+should|points?\s+(?:does|for)\s+a\s+wicket|players?\s+from\s+one\s+team|captain\s+and\s+vice|how\s+do\s+fantasy\s+.*points|fantasy\s+cricket\s+points/i;
/** Match fantasy XI / Dream11 / expert team / who will perform — use suggest_fantasy_xi. */
const FANTASY_XI_WORDS =
  /fantasy\s*(?:team|xi|11|winning)|dream[\s.]*11|dream\s*team|\bin\s+dream\s+team\b|\bdt\b|my11|my\s*11|top\s*11|playing\s*11|playing\s*xi|expert(?:\s+winning)?\s*team|winning\s*team\s*11|11\s*player|final\s+fantasy|khiladi|खिलाड़|performance\s*dega|kaun\s+performance|who\s+(?:will\s+)?perform|best\s+(?:fantasy\s+)?(?:xi|11|team)|suggest(?:ed)?\s+(?:fantasy\s+)?(?:xi|11|team)|kisko\s+captan|kis(?:ko)?\s+captain|captan\s*bnaye|captain\s*bnaye|कप्तान|उप[\s-]*कप्तान|vice\s*captain|voice\s*captain|c\s*\/?\s*vc|fantasy\s*mein\s*captan|grand\s*league|grandly|ग्रैंडली|ग्रेन?ड\s*लीग|kons[ae]\s+player\s+chalega|kaunsa\s+player\s+chalega|player\s+chalega|kons[ae]\s+khiladi|behtarin\s+(?:11|khiladi|player)|best\s+11\s+player|jyada\s+point|ज्यादा\s*पॉ?इंट|पॉ?इंट\s*देगा|points?\s*dega|point\s*dega|kaun\s*sa\s+player.{0,24}point|player.{0,16}(?:jyada\s+)?points?/i;
/** ILT20 / International League T20 league asks. */
const ILT_LEAGUE_WORDS =
  /\bilt\b|\bilt20\b|i\s*l\s*t\s*20|international\s+league\s*(?:t20)?|uae\s*t20|il\s*t20/i;
/** Fixture "who will fire / top player" without Dream11 keywords — still fantasy/form when teams named. */
const MORE_RUN_WORDS = String.raw`(?:jada|jaada|jyada|zyada|jyaada|ज्यादा)`;
const FIXTURE_PLAYER_FORM_WORDS =
  new RegExp(
    String.raw`kons[ae]\s+player\s+chalega|kaunsa\s+player\s+chalega|player\s+chalega|which\s+player\s+will\s+(?:perform|fire|play)|top\s+(?:5\s+)?(?:batters?|batsmen|players?|khiladi)|behtarin\s+(?:khiladi|player)|best\s+player|kons[ae]\s+khiladi\s+chalega|jyada\s+point|points?\s*dega|point\s*dega|पॉ?इंट\s*देगा|ज्यादा\s*पॉ?इंट|kaun\s*sa\s+player.{0,24}point|kaun\s*kaun\s*sa\s+player|कौन[-\s]*कौन\s*sa\s+player|कौन\s*सा\s+प्लेयर|kon\s+${MORE_RUN_WORDS}\s+run|kaun\s+${MORE_RUN_WORDS}\s+run|${MORE_RUN_WORDS}\s+run\s+(?:mareg|bana|banaa)|sabse\s+${MORE_RUN_WORDS}\s+run|player.{0,24}${MORE_RUN_WORDS}\s+run|player.{0,24}most\s+runs?|प्लेयर.{0,24}most\s+runs?|most\s+runs?\s+(?:today|aaj|in\s+(?:this|the)\s+match)|(?:who|which\s+player).{0,20}most\s+runs?|who\s+will\s+score\s+the\s+most|kon\s+${MORE_RUN_WORDS}\s+wicket|kaun\s+${MORE_RUN_WORDS}\s+wicket|${MORE_RUN_WORDS}\s+wicket\s+leg|sabse\s+${MORE_RUN_WORDS}\s+wicket|most\s+wickets?\s+(?:today|aaj)|who\s+will\s+take\s+the\s+most\s+wicket|कौन\s*ज्यादा\s*रन|सबसे\s*ज्यादा\s*रन|कौन\s*ज्यादा\s*विकेट`,
    'i',
  );

/** Top run-scorer lean (not full innings project_score). */
const TOP_BATTER_FORM_ASK =
  new RegExp(
    String.raw`kon\s+${MORE_RUN_WORDS}\s+run|kaun\s+${MORE_RUN_WORDS}\s+run|${MORE_RUN_WORDS}\s+run\s+(?:mareg|bana|banaa)|run\s+banaa?\s+sh?akta|sabse\s+${MORE_RUN_WORDS}\s+run|player.{0,28}${MORE_RUN_WORDS}\s+run|player.{0,28}most\s+runs?|प्लेयर.{0,28}most\s+runs?|most\s+runs?\s+(?:today|aaj|in\s+(?:this|the)\s+match)|(?:who|which\s+player).{0,24}most\s+runs?|who\s+will\s+score\s+the\s+most|top\s+(?:5\s+)?batters?|कौन\s*ज्यादा\s*रन|सबसे\s*ज्यादा\s*रन`,
    'i',
  );

/** Top wicket-taker lean (form + pitch spin/pace). */
const TOP_BOWLER_FORM_ASK =
  /kon\s+jada\s+wicket|kaun\s+jada\s+wicket|kon\s+jyada\s+wicket|jada\s+wicket\s+leg|jyada\s+wicket\s+leg|sabse\s+(?:jyada|jada)\s+wicket|most\s+wickets?\s+(?:today|aaj)|who\s+will\s+take\s+the\s+most\s+wicket|top\s+(?:5\s+)?bowlers?|कौन\s*ज्यादा\s*विकेट/i;
/** Fantasy / Dream11 style — never treat as a player name. */
const FANTASY_WORDS = new RegExp(
  `(?:${FANTASY_RULES_WORDS.source})|(?:${FANTASY_XI_WORDS.source})|\\bfantasy\\b`,
  'i',
);
/** Playing conditions / playing-XI rules (not live score, not Cricsheet). */
const RULES_WORDS =
  /bouncers?\s+(?:are\s+)?allowed|how\s+many\s+bouncers?|overseas\s+players?\s+(?:can\s+)?play|how\s+many\s+overseas|fielding\s+restriction|free\s+hit|new\s+ball|powerplay\s+fielders?|no[- ]?ball\s+rule/i;
/** Tournament structure meta (match count / team count) — not Final-winner titles. */
const TOURNAMENT_META_WORDS =
  /how\s+many\s+matches?\s+(?:are\s+)?(?:there\s+)?in|matches?\s+(?:are\s+)?(?:there\s+)?in\s+(?:a\s+|the\s+)?(?:world\s*cup|asia\s*cup|ipl|t20\s*world)|world\s*cup\s+have\s+\d+\s+match|how\s+many\s+teams?\s+(?:play|are\s+there|in)|teams?\s+play\s+in\s+(?:the\s+)?ipl|ipl\s+me\s+kitn[ae]\s+team/i;
/** Live board list — no matchId required. */
const LIVE_MATCHES_WORDS =
  /(?:which|what|any|kitne|kaun\s*se|कौन\s*से)?\s*(?:matches?\s+)?(?:are\s+)?live(?:\s+right\s+now)?|live\s+matches?|अभी\s*(?:कौन\s*से\s*)?मैच\s*लाइव|लाइव\s*मैच/i;
/** Upcoming fixtures — optional team (India). */
const UPCOMING_MATCHES_WORDS =
  /upcoming\s+(?:india(?:n)?\s+)?(?:odi\s+|t20\s+|test\s+)?match|india(?:n|'?s)?\s+upcoming|upcoming\s+(?:odi|t20|test)|next\s+(?:india(?:n)?\s+)?match|india\s+ki\s+next|next\s+match\s+kab|kab\s+(?:he|hai)\s*(?:next\s+)?match|भारत\s*के\s*upcoming|upcoming\s*मैच|आगामी\s*(?:भारत\s*)?मैच|india\s+schedule|भारत\s*(?:का|की)\s*(?:अगला|अगली)|अगला\s*मैच\s*कब/i;
/** Yesterday / last-night finished fixture (not tournament Final winners). */
const RECENT_MATCH_WORDS =
  /\bkal\b|yesterday|last\s+night|last\s+match|recent\s+match|jo\s+match\s+huva|match\s+huva|हुआ|हुवा|कल\s*(?:का|के)?\s*मैच|पिछल[ाे]\s*मैच|uska\s+details|match\s+details|result\s+of\s+(?:the\s+)?match|who\s+won\s+(?:the\s+)?(?:sl|pak|ind|aus|eng)|how\s+win\s+\w+\s+vs/i;
/** Career top players by format (not a named player lookup). */
const TOP_FORMAT_PLAYERS_WORDS =
  /top\s+players?(?:\s+of|\s+in)?\s*(?:t20|odi|test)|(?:t20|odi|test)\s*(?:me|mein|में)?\s*top\s+players?|टॉप\s*प्लेयर|best\s+players?(?:\s+in|\s+of)?\s*(?:t20|odi)/i;

/** Require separators with spaces so "huva" does not match as "hu"+"v"+"a". */
const TEAM_PAIR_RE =
  /([A-Za-z][\w.'-]{0,24})\s+(?:vs\.?|v|versus|बनाम|व|और|aur|या|or)\s+([A-Za-z][\w.'-]{0,24})/i;

const TEAM_CODE_EXPAND: Record<string, string> = {
  sl: 'Sri Lanka',
  'sri lanka': 'Sri Lanka',
  shrilanka: 'Sri Lanka',
  pak: 'Pakistan',
  ind: 'India',
  india: 'India',
  bharat: 'India',
  aus: 'Australia',
  australia: 'Australia',
  eng: 'England',
  england: 'England',
  nz: 'New Zealand',
  sa: 'South Africa',
  ban: 'Bangladesh',
  afg: 'Afghanistan',
  wi: 'West Indies',
  dcp: 'Dubai Capitals',
  mie: 'MI Emirates',
  dv: 'Desert Vipers',
  adkr: 'Abu Dhabi Knight Riders',
  gg: 'Gulf Giants',
  sw: 'Sharjah Warriors',
  'rsa-a': 'South Africa A',
  'rsa a': 'South Africa A',
  'sa-a': 'South Africa A',
  'eng-a': 'England A',
  'eng a': 'England A',
  warriorz: 'Sharjah Warriors',
  mlr: 'Melbourne Renegades',
  'mlr-w': 'Melbourne Renegades Women',
  prs: 'Perth Scorchers',
  'prs-w': 'Perth Scorchers Women',
  mls: 'Melbourne Stars',
  sss: 'Sydney Sixers',
  syt: 'Sydney Thunder',
  ads: 'Adelaide Strikers',
  hbh: 'Hobart Hurricanes',
  brh: 'Brisbane Heat',
  // WBBL women franchises (users type PS-W / PSW / BH W).
  'ps-w': 'Perth Scorchers Women',
  psw: 'Perth Scorchers Women',
  'ps w': 'Perth Scorchers Women',
  'bh-w': 'Brisbane Heat Women',
  bhw: 'Brisbane Heat Women',
  'bh w': 'Brisbane Heat Women',
  'perth scorchers women': 'Perth Scorchers Women',
  'brisbane heat women': 'Brisbane Heat Women',
  // Youth / A-team short codes from live boards.
  'indw-u19': 'India Women U19',
  'ind w u19': 'India Women U19',
  'indwu19': 'India Women U19',
  'engw-u19': 'England Women U19',
  'eng w u19': 'England Women U19',
  'engwu19': 'England Women U19',
  'inda-w': 'India A Women',
  'inda w': 'India A Women',
  'enga-w': 'England A Women',
  'enga w': 'England A Women',
  nep: 'Nepal',
  nepal: 'Nepal',
  uga: 'Uganda',
  uganda: 'Uganda',
  nam: 'Namibia',
  namibia: 'Namibia',
  mi: 'Mumbai Indians',
  charger: 'Chargers',
  chargers: 'Chargers',
};

function expandAskTeam(raw: string): string {
  const key = raw.trim().toLowerCase().replace(/\./g, '').replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const compact = key.replace(/[\s-]/g, '');
  return TEAM_CODE_EXPAND[key] ?? TEAM_CODE_EXPAND[compact] ?? raw.trim();
}

/** ILT short codes — "DC vs SW" means Dubai Capitals, not Delhi Capitals. */
const ILT_SIDE =
  /dubai\s+capitals|mi\s+emirates|desert\s+vipers|abu\s+dhabi\s+knight|gulf\s+giants|sharjah\s+warrior|dcp|mie|dv|adkr|gg|\bsw\b/i;

function disambiguateDcPair(a: string, b: string): [string, string] {
  const fix = (x: string, other: string) => {
    if (!/^dc$/i.test(x)) return x;
    // Paired with an ILT side (SW / MIE / …) → Dubai Capitals, not Delhi Capitals.
    if (ILT_SIDE.test(other) || /^sw$/i.test(other)) return 'Dubai Capitals';
    return x;
  };
  return [fix(a, b), fix(b, a)];
}

function guessTeamPair(question: string): [string, string] | null {
  const m = TEAM_PAIR_RE.exec(question) ?? TEAMS_VS.exec(question);
  if (m) {
    let a = expandAskTeam(m[1].replace(/[.\-]+$/g, ''));
    let b = expandAskTeam(m[2].replace(/[.\-]+$/g, ''));
    [a, b] = disambiguateDcPair(a, b);
    if (a.length >= 2 && b.length >= 2) {
      if (!/^(match|details|result|score|the|a|an|kal|yesterday|team|teem)$/i.test(a) &&
          !/^(match|details|result|score|the|a|an|kal|yesterday|team|teem)$/i.test(b)) {
        return [a, b];
      }
    }
  }
  // "Australia England aaj ke match" / "eng aus dream11" / "PS-W BH-W" without explicit vs.
  // Prefer longer youth/women codes before bare "ind"/"eng". Avoid bare "sa" (Hinglish "kaun sa").
  const known =
    /\b(india\s+women\s+u19|england\s+women\s+u19|indw-u19|engw-u19|inda-w|enga-w|south\s+africa\s+a|england\s+a|rsa-a|eng-a|sa-a|australia|aus|england|eng|india|ind|pakistan|pak|new\s+zealand|nz|south\s+africa|sri\s+lanka|sl|bangladesh|ban|afghanistan|afg|west\s+indies|wi|ps-w|psw|bh-w|bhw|dcp|\bdc\b|mie|dv|adkr|gg|sw|mlr|prs|mls|sss|syt|ads|hbh|brh|perth\s+scorchers(?:\s+women)?|brisbane\s+heat(?:\s+women)?|dubai\s+capitals|mi\s+emirates|sharjah\s+warrior[sz]?)\b/gi;
  const found: string[] = [];
  let hit: RegExpExecArray | null;
  while ((hit = known.exec(question)) && found.length < 2) {
    const raw = hit[1].replace(/\s+/g, ' ');
    // Bare "sa" removed from the list; keep explicit "south africa" only.
    if (/^sa$/i.test(raw)) continue;
    const exp = expandAskTeam(raw);
    if (!found.some((f) => f.toLowerCase() === exp.toLowerCase())) found.push(exp);
  }
  if (found.length === 2) {
    const [a, b] = disambiguateDcPair(found[0]!, found[1]!);
    return [a, b];
  }
  return null;
}

export function wantsPersonalBio(question: string): boolean {
  return PERSONAL_BIO_WORDS.test(normalizeAskQuestion(question));
}

export function wantsTossAsk(question: string): boolean {
  return TOSS_WORDS.test(normalizeAskQuestion(question));
}

/** Match-winner / who wins (never toss). */
export function wantsWinAsk(question: string): boolean {
  const q = normalizeAskQuestion(question);
  if (TOSS_WORDS.test(q)) return false;
  return WIN_PROB_WORDS.test(q) || MATCH_POSITION_WORDS.test(q);
}

/** True for Dream11 / expert XI style asks (not pure fantasy rules). */
export function wantsFantasyXi(question: string): boolean {
  const q = normalizeAskQuestion(question);
  // Rules meta (WK count / points) must stay on curated knowledge answers.
  if (FANTASY_RULES_WORDS.test(q)) return false;
  // "kaun jitega / match kon jeetega" is match-win, not Dream11.
  if (wantsWinAsk(q) && !FANTASY_XI_WORDS.test(q) && !FIXTURE_PLAYER_FORM_WORDS.test(q)) return false;
  if (FANTASY_XI_WORDS.test(q)) return true;
  // "today ilt match best player" — league + best/top player → fantasy form, not live board dump.
  if (ILT_LEAGUE_WORDS.test(q) && (FIXTURE_PLAYER_FORM_WORDS.test(q) || /best|top|player|khiladi|fantasy|dream|xi|11/i.test(q))) {
    return true;
  }
  // "konsa player chalega" / "kon jada run|wicket" — form when teams named OR match is open (plan passes matchId).
  if (FIXTURE_PLAYER_FORM_WORDS.test(q)) {
    if (guessTeamPair(q) || guessFantasyTeam(q)) return true;
    if (TOP_BATTER_FORM_ASK.test(q) || TOP_BOWLER_FORM_ASK.test(q)) return true;
  }
  return false;
}

export function wantsIltLeagueAsk(question: string): boolean {
  return ILT_LEAGUE_WORDS.test(normalizeAskQuestion(question));
}

/** Pitch/ground conditions for a cricket match (not generic city weather). */
export function wantsPitchAsk(question: string): boolean {
  const q = normalizeAskQuestion(question);
  if (PITCH_CONDITION_WORDS.test(q)) return true;
  // "pitch" / "पिच" with match context, but not coaching "short-pitched bowling".
  if (VENUE_WORDS.test(q) && /condition|report|today|match|कंडीशन|रिपोर्ट|आज|मैच/i.test(q) && !/short[- ]pitched|bouncer/i.test(q)) {
    return true;
  }
  return false;
}

const GROUND_ASK = /ground|stadium|venue|pitch|मैदान|पिच|स्टेडियम/i;
const TEAM_INFO_ASK =
  /(?:pur[ei]|poor[ei]|full|whole|both|dono|दोनों|पूरी)\s*team|team\s*(?:ki|ka|ke|ki\s*)?\s*(?:jankari|info|details?|list|players?)|squads?|playing\s*(?:xi|11|eleven)|players?\s*list|टीम\s*(?:की|का|के)?\s*(?:जानकारी|लिस्ट|खिलाड़ी)|खिलाड़ी/i;

/** "Ground aur pure team ki jankari" → pitch/venue report plus both teams' XI/squad. */
export function wantsGroundTeamInfo(question: string): boolean {
  const q = normalizeAskQuestion(question);
  return GROUND_ASK.test(q) && TEAM_INFO_ASK.test(q) && !/short[- ]pitched|bouncer/i.test(q);
}

const LEAGUE_ASK_RE: Array<[RegExp, string]> = [
  [/\bwbbl\b|women'?s?\s*big\s*bash|महिला\s*बिग\s*बैश/i, 'WBBL'],
  [/big\s*bash|bigbash|\bbbl\b|बिग\s*बैश/i, 'Big Bash'],
  [/\bipl\b|indian\s+premier|आईपीएल|आयपीएल/i, 'IPL'],
  [/\bpsl\b|pakistan\s+super/i, 'PSL'],
  [/\bcpl\b|caribbean\s+premier/i, 'CPL'],
  [/\bsa20\b/i, 'SA20'],
  [/\bilt20\b/i, 'ILT20'],
  [/\bbpl\b|bangladesh\s+premier/i, 'BPL'],
  [/\blpl\b|lanka\s+premier/i, 'LPL'],
  [/\bmlc\b|major\s+league\s+cricket/i, 'MLC'],
  [/the\s+hundred/i, 'The Hundred'],
  [/\bwpl\b|women'?s\s+premier/i, 'WPL'],
];

/** Domestic franchise league named in the ask (Big Bash, IPL …). */
export function guessLeagueAsk(question: string): string | null {
  const q = normalizeAskQuestion(question);
  for (const [re, label] of LEAGUE_ASK_RE) if (re.test(q)) return label;
  return null;
}

/** "1st match", "first match", "pehla match", "पहला मैच" → 1 (1-based). */
export function guessMatchOrdinal(question: string): number | null {
  const q = normalizeAskQuestion(question);
  const words: Array<[RegExp, number]> = [
    [/\b(?:1st|first|pehla|pehle|pahla|pahle)\b|पहला|पहले/i, 1],
    [/\b(?:2nd|second|dusra|doosra)\b|दूसरा/i, 2],
    [/\b(?:3rd|third|teesra|tisra)\b|तीसरा/i, 3],
    [/\b(?:4th|fourth|chautha)\b|चौथा/i, 4],
  ];
  const hasMatch = /match|मैच/i.test(q);
  if (!hasMatch) return null;
  for (const [re, n] of words) if (re.test(q)) return n;
  return null;
}

/**
 * League fixture ask: "bigbash ka aaj 1st match ki info", "only bigbash league".
 * Archive asks (winners, stats, standings) are excluded — those use history tools.
 */
export function wantsLeagueMatchInfo(question: string): boolean {
  const q = normalizeAskQuestion(question);
  if (!guessLeagueAsk(q)) return false;
  if (/winner|champion|title|history|record|stats?|standings?|points\s*table|orange|purple|most\s+(?:runs|wickets)|who\s+won|jeet|जीत|विजेता|trophy/i.test(q)) {
    return false;
  }
  return (
    guessMatchOrdinal(q) != null ||
    /\b(?:only|sirf|bas)\b|सिर्फ|केवल/i.test(q) ||
    (/match|मैच/i.test(q) && /\b(?:aaj|today|abhi|now|live|next)\b|आज|अभी|लाइव|info|jankari|जानकारी|details?/i.test(q))
  );
}

/** Single team code/name for fantasy asks (e.g. INDW-u19 … point dega). */
export function guessFantasyTeam(question: string): string | null {
  const pair = guessTeamPair(question);
  if (pair) return null;
  const codes =
    /\b(indw-u19|engw-u19|inda-w|enga-w|ps-w|psw|bh-w|bhw|dcp|mie|dv|adkr|gg|sw|ind|aus|eng|pak|nz|sl|ban|afg|wi)\b/i.exec(
      question,
    );
  if (codes) return expandAskTeam(codes[1]!);
  const named =
    /\b(india\s+women\s+u19|england\s+women\s+u19|india\s+a\s+women|perth\s+scorchers(?:\s+women)?|brisbane\s+heat(?:\s+women)?)\b/i.exec(
      question,
    );
  return named ? expandAskTeam(named[1]!) : null;
}

/** Live match questions that must never fall through to Cricsheet archive when matchId is set. */
export function isLiveMatchQuestion(question: string): boolean {
  return (
    wantsLiveRequiredRate(question) ||
    LIVE_TARGET_STATUS_WORDS.test(question) ||
    NEXT_WICKET_WORDS.test(question) ||
    TOSS_WORDS.test(question) ||
    WIN_PROB_WORDS.test(question) ||
    CHASE_POSSIBLE_WORDS.test(question) ||
    TARGET_WORDS.test(question) ||
    CHASE_FINISH_WORDS.test(question) ||
    PROJECT_SCORE_WORDS.test(question) ||
    NEXT_OVERS_WORDS.test(question) ||
    NEXT_BALLS_WORDS.test(question) ||
    FIRST_OVERS_WORDS.test(question) ||
    LAST_OVERS_WORDS.test(question) ||
    OVERS_LEFT_WORDS.test(question) ||
    MATCH_POSITION_WORDS.test(question) ||
    wantsPitchAsk(question) ||
    wantsLanguageSwitch(question) != null ||
    /next\s+wicket|projected|project_score|run\s*rate|\brrr\b/i.test(question)
  );
}
const TEAMS_VS = /([A-Z][\w']*(?:\s+[A-Z][\w']*){0,3})\s+(?:vs\.?|v|versus|बनाम)\s+([A-Z][\w']*(?:\s+[A-Z][\w']*){0,3})/;
const NAME_PARTICLES = new Set(['de', 'van', 'du', 'der', 'la', 'le', 'da']);
const NOT_A_NAME = new Set([
  'what', 'how', 'tell', 'show', 'give', 'is', 'does', 'did', 'who', 'which', 'career', 'record', 'records', 'stats', 'statistics',
  'top', 'players', 'player', 'best',
  'odi', 't20', 't20i', 'test', 'ipl', 'me', 'the', 'in', 'of', 'a', 'an', 'to', 'for', 'from', 'with', 'this', 'that',
  'there', 'many', 'much', 'his', 'her', 'their', 'has', 'have', 'had', 'was', 'were', 'are', 'been', 'icc',
  'men', 'mens', "men's", 'women', 'womens', "women's", 'world', 'cup', 'wc', 'asia', 'champions', 'trophy', 'ashes',
  'century', 'centuries', 'hundred', 'hundreds', 'fifty', 'fifties', 'run', 'runs', 'wicket', 'wickets', 'average', 'strike',
  'rate', 'match', 'matches', 'tournament', 'event', 'please', 'about', 'player', 'players', 'batting', 'bowling', 'economy',
  'all', 'overall', 'total', 'totals', 'complete', 'entire', 'full',
  'win', 'won', 'winner', 'winning', 'lifted', 'champion', 'final', 'chance', 'probability', 'projected', 'project',
  'will', 'vs', 'versus', 'per', 'over', 'overs', 'need', 'needs', 'needed', 'score', 'scoring', 'make', 'get',
  'current', 'batter', 'batters', 'batsman', 'batsmen', 'performing', 'performance', 'wa', 'ql', 'team', 'teams',
  'point', 'points', 'dega', 'jyada', 'dream', 'fantasy', 'pitch', 'condition', 'conditions', 'weather',
  'next', 'kab', 'kb', 'hogi', 'hoga', 'hogaa', 'sakta', 'sakata', 'sakte', 'sakate', 'saka', 'kon', 'kaun', 'kya', 'hai', 'hain',
  // Hinglish verbs/particles — "nikal sakate" / "sharma ne" must never become a fake player name.
  'nikal', 'nikaal', 'nikale', 'bana', 'banaye', 'banaya', 'banegi', 'banega', 'kitne', 'kitna', 'kitni', 'kitane', 'kitana',
  'pahale', 'pehle', 'pehela', 'shuruati', 'powerplay', 'power', 'play', 'me', 'mein', 'mai', 'se', 'ko', 'ka', 'ki', 'ke',
  'ne', 'heen', 'hi', 'tha', 'thi', 'the', 'liye', 'liya', 'mare', 'mara', 'kiye', 'kiya', 'wala', 'wali',
  'centry', 'wkt', 'wkts',
  'ind', 'nz', 'aus', 'eng', 'pak', 'sa', 'wi', 'sl', 'ban', 'afg',
  'kitna', 'kitne', 'kaise', 'when', 'fall', 'falls', 'out', 'might', 'reach', 'set', 'mil', 'sakat', 'total',
  'compare', 'compared', 'across', 'between', 'against', 'result', 'results', 'available', 'specified', 'international',
  'distinguish', 'series', 'format', 'formats', 'season', 'seasons', 'year', 'years', 'performance', 'opponent',
  'most', 'best', 'highest', 'lowest', 'same', 'same', 'and', 'or', 'if', 's', 'but', 'provide', 'without', 'specifying',
  'source', 'backed', 'answer', 'check', 'whether', 'citation', 'data', 'supports', 'it',
  // Common team codes / short names — never treat as player names in live asks.
  'ban', 'afg', 'ind', 'aus', 'eng', 'nz', 'pak', 'sl', 'sa', 'wi', 'uae', 'ned', 'ire', 'sco', 'usa',
  'bangladesh', 'afghanistan', 'india', 'australia', 'england', 'pakistan', 'scotland', 'canada', 'namibia',
]);

/** Single-token stars users type in Hinglish ("bumrah ne ipl me kitne wkt"). */
const KNOWN_SINGLE_PLAYERS: Record<string, string> = {
  bumrah: 'Jasprit Bumrah',
  kohli: 'Virat Kohli',
  rohit: 'Rohit Sharma',
  dhoni: 'MS Dhoni',
  jadeja: 'Ravindra Jadeja',
  pandya: 'Hardik Pandya',
  rahul: 'KL Rahul',
  sky: 'Suryakumar Yadav',
  warner: 'David Warner',
};

const titleCase = (word: string) => {
  const lower = word.toLowerCase();
  if (NAME_PARTICLES.has(lower)) return lower;
  if (word.length <= 3 && word === word.toUpperCase()) return word;
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
};

/** First 2+ word run that looks like a player name ("Virat Kohli" or lowercase "rohit sharma"). */
export function guessPlayerName(question: string): string | null {
  // Strip possessives so "Rohit Sharma's" / "India's result" do not become "Sharma S" / "S Result".
  const normalized = question
    .replace(/[’']/g, "'")
    .replace(/([A-Za-z])'s\b/gi, '$1')
    .replace(/\b\d{4}\b/g, ' ');
  const tokens = normalized.split(/[\s,?!:;'"()]+/).filter(Boolean);
  const runs: string[][] = [];
  let current: string[] = [];
  for (const token of tokens) {
    const lower = token.toLowerCase();
    const particle = NAME_PARTICLES.has(lower);
    const nameLike =
      /^[A-Za-z][A-Za-z.-]{1,24}$/.test(token) && // at least 2 letters — drops lone "s"
      !NOT_A_NAME.has(lower);
    if (nameLike || (particle && current.length > 0)) current.push(token);
    else {
      if (current.length) runs.push(current);
      current = [];
    }
  }
  if (current.length) runs.push(current);
  const candidates = runs
    .map((run) => run.filter((w) => !NOT_A_NAME.has(w.toLowerCase())))
    .filter((run) => run.filter((w) => !NAME_PARTICLES.has(w.toLowerCase())).length >= 2)
    .sort((a, b) => b.length - a.length);
  if (candidates[0]) return candidates[0].slice(0, 4).map(titleCase).join(' ');
  // Hinglish single-token stars: "bumrah ne ipl me kitne wkt".
  for (const token of tokens) {
    const known = KNOWN_SINGLE_PLAYERS[token.toLowerCase()];
    if (known) return known;
  }
  return null;
}

/** Follow-up language switch ("same answer English me bata"). */
export function wantsLanguageSwitch(question: string): 'en' | 'hi' | null {
  if (LANGUAGE_SWITCH_EN.test(question)) return 'en';
  if (LANGUAGE_SWITCH_HI.test(question)) return 'hi';
  return null;
}

/** Drop "Hindi mein" / "in English" so the cricket ask can still be planned. */
export function stripLanguageSwitch(question: string): string {
  return question
    .replace(LANGUAGE_SWITCH_EN, ' ')
    .replace(LANGUAGE_SWITCH_HI, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when the remaining text still looks like a cricket ask (not a bare language switch). */
export function hasCricketAskSubstance(question: string): boolean {
  const q = stripLanguageSwitch(normalizeAskQuestion(question));
  if (q.length < 6) return false;
  return (
    wantsWinAsk(q) ||
    wantsFantasyXi(q) ||
    wantsTossAsk(q) ||
    wantsPitchAsk(q) ||
    PROJECT_SCORE_WORDS.test(q) ||
    TARGET_WORDS.test(q) ||
    FIRST_N_RUNS_ASK.test(q) ||
    FIRST_OVERS_WORDS.test(q) ||
    NEXT_OVERS_WORDS.test(q) ||
    NEXT_BALLS_WORDS.test(q) ||
    CHASE_POSSIBLE_WORDS.test(q) ||
    LIVE_TARGET_STATUS_WORDS.test(q) ||
    guessTeamPair(q) != null ||
    /\b(?:score|match|team|player|wicket|over|toss|dream|fantasy|h2h|head|ipl|t20|odi|test|रन|मैच|टीम|विकेट)\b/i.test(q)
  );
}

/**
 * Offline clarify for meta/tester prompts or bare language-switch without cricket content.
 * Returns null when the normal tool plan should run.
 */
export function directClarifyAnswer(question: string, language: 'en' | 'hi'): string | null {
  const switchTo = wantsLanguageSwitch(question);
  // "… kaun jitega Hindi mein" → still answer the cricket ask (gateway strips + switches lang).
  if (switchTo && !hasCricketAskSubstance(question)) {
    return switchTo === 'hi' || language === 'hi'
      ? 'पिछला जवाब सेव नहीं रहता। क्रिकेट सवाल फिर पूछें — मैं उसी भाषा में जवाब दूंगा।'
      : 'I do not keep the previous answer. Ask your cricket question again and I will answer in that language.';
  }
  if (TESTER_META_ASK.test(question.trim())) {
    return language === 'hi'
      ? 'कृपया सीधा क्रिकेट सवाल पूछें (जैसे "IPL 2024 कौन जीता?" या खिलाड़ी का नाम)।'
      : 'Please ask the cricket question directly (e.g. "Who won IPL 2024?" or a player name).';
  }
  return null;
}

/**
 * Curated cricket rules / fantasy / tournament-meta answers (no tools).
 * Keeps common user asks out of Cricsheet Final-winner / fake player-name paths.
 */
export function directKnowledgeAnswer(questionRaw: string, language: 'en' | 'hi'): string | null {
  const q = normalizeAskQuestion(questionRaw);
  const hi = language === 'hi';

  if (/bouncers?\s+(?:are\s+)?allowed|how\s+many\s+bouncers?/i.test(q)) {
    return hi
      ? 'आमतौर पर एक ओवर में अधिकतम 2 शॉर्ट-पिच बॉल (बाउंसर) बल्लेबाज के कंधे से ऊपर की अनुमति होती है (ODI/T20 नियम के अनुसार)। तीसरी पर नो-बॉल हो सकती है।'
      : 'Usually a maximum of 2 bouncers (short-pitched balls above shoulder height) are allowed per over in ODI/T20. A third can be called a no-ball.';
  }
  if (/overseas\s+players?|how\s+many\s+overseas/i.test(q) && /\bipl\b|match|playing|xi|team/i.test(q)) {
    return hi
      ? 'IPL प्लेइंग XI में आमतौर पर अधिकतम 4 ओवरसीज खिलाड़ी मैदान पर हो सकते हैं (नियम सीजन के हिसाब से बदल सकते हैं)।'
      : 'In an IPL match, a team can usually field a maximum of 4 overseas players in the playing XI (rules can change by season).';
  }
  if (TOURNAMENT_META_WORDS.test(q) && /world\s*cup/i.test(q)) {
    return hi
      ? 'वर्ल्ड कप में मैचों की संख्या संस्करण के अनुसार बदलती है — जैसे 2023 पुरुष ODI वर्ल्ड कप में 48 मैच हुए (10 टीमें)।'
      : 'World Cup match count varies by edition — for example the 2023 Men\'s ODI World Cup had 48 matches (10 teams).';
  }
  if (TOURNAMENT_META_WORDS.test(q) && /asia\s*cup/i.test(q)) {
    return hi
      ? 'एशिया कप में मैचों की संख्या फॉर्मेट/टीमों के अनुसार बदलती है — हाल के संस्करणों में आमतौर पर लगभग 13–19 मैच होते हैं।'
      : 'Asia Cup match counts vary by format and teams — recent editions usually have about 13–19 matches.';
  }
  if (/how\s+many\s+teams?\s+(?:play|are\s+there|in)|teams?\s+play\s+in\s+(?:the\s+)?ipl|ipl.{0,20}kitn[ae]\s+team/i.test(q) && /\bipl\b|indian\s+premier\s+league|आयपीएल|आईपीएल/i.test(q)) {
    return hi
      ? 'IPL में अभी 10 टीमें खेलती हैं।'
      : 'The IPL currently has 10 teams.';
  }
  if (/how\s+many\s+times?.{0,60}(?:india|bharat).{0,40}asia\s*cup|(?:india|bharat).{0,40}won.{0,40}asia\s*cup|asia\s*cup.{0,40}(?:india|bharat).{0,40}won/i.test(q)) {
    return hi
      ? 'भारत ने एशिया कप 8 बार जीता है (सबसे हाल 2023) — पुरुष टूर्नामेंट में सबसे अधिक खिताब।'
      : 'India have won the Asia Cup 8 times (most recently in 2023) — the most titles in the men\'s tournament.';
  }
  // Famous completed ICC finals (fallback when archive Final rows are missing).
  if (
    EVENT_WINNER_WORDS.test(q) &&
    /2023/.test(q) &&
    /(?:odi\s+)?(?:world|word)\s*cup|\bwc\b|विश्व\s*कप/i.test(q) &&
    !/t20|टी\s*20|टी20/i.test(q)
  ) {
    return hi
      ? '2023 पुरुष ODI वर्ल्ड कप ऑस्ट्रेलिया ने जीता (फाइनल में भारत को हराया)।'
      : 'Australia won the 2023 Men\'s ODI World Cup (beat India in the final).';
  }
  if (
    EVENT_WINNER_WORDS.test(q) &&
    /2026/.test(q) &&
    /t20\s*(?:world|word)\s*cup|world\s*t20|टी\s*20\s*विश्व|टी20\s*विश्व/i.test(q)
  ) {
    return hi
      ? '2026 पुरुष T20 वर्ल्ड कप भारत ने जीता — फाइनल में न्यूज़ीलैंड को 96 रनों से हराया (अहमदाबाद)।'
      : 'India won the 2026 Men\'s T20 World Cup — beat New Zealand by 96 runs in the Ahmedabad final.';
  }
  // Rules-only fantasy (not Dream11 XI picks — those use suggest_fantasy_xi).
  if (FANTASY_RULES_WORDS.test(q) || (FANTASY_WORDS.test(q) && !wantsFantasyXi(q))) {
    if (/wicketkeepers?|wk\b/i.test(q)) {
      return hi
        ? 'ज्यादातर फैंटेसी ऐप्स (जैसे Dream11) में 1–4 विकेटकीपर चुन सकते हैं; आमतौर पर 1 या 2 WK सुरक्षित होते हैं।'
        : 'On most fantasy apps (e.g. Dream11) you can pick 1–4 wicketkeepers; most lineups use 1 or 2 WK.';
    }
    if (/points?|wicket\s+earn|earn.{0,20}wicket/i.test(q)) {
      return hi
        ? 'Dream11-स्टाइल स्कोरिंग में गेंदबाज को विकेट पर अक्सर लगभग 25 अंक मिलते हैं (प्लेटफॉर्म नियम अलग हो सकते हैं)।'
        : 'In Dream11-style scoring a bowling wicket is often worth about 25 points (exact rules vary by platform).';
    }
    if (/players?\s+from\s+one\s+team|one\s+team\s+can\s+i\s+select|max(?:imum)?\s+from\s+(?:a\s+|one\s+)?team/i.test(q)) {
      return hi
        ? 'ज्यादातर फैंटेसी ऐप्स में एक ही असली टीम से अधिकतम 7 खिलाड़ी चुन सकते हैं।'
        : 'Most fantasy apps let you select a maximum of 7 players from any one real team.';
    }
    if (/captain|vice/i.test(q)) {
      return hi
        ? 'फैंटेसी में कैप्टन के अंक आमतौर पर 2× और वाइस-कैप्टन 1.5× होते हैं (ऐप के नियम देखें)।'
        : 'In fantasy cricket the captain usually scores 2× points and the vice-captain 1.5× (check your app rules).';
    }
  }

  // Common Laws / playing conditions (offline — no match required).
  if (/\blbw\b|leg[\s-]?before/i.test(q)) {
    return hi
      ? 'LBW: गेंद पिच पर लीगल हो, पैड से टकराए, विकेट की सीध में हो, और अंपायर के हिसाब से विकेट लगने वाली हो — तब आउट हो सकता है (एज/शॉट आदि अपवाद लागू)।'
      : 'LBW: the ball must be legal, hit the pad in line, and be going on to hit the stumps — then the batter can be out (edge / shot exceptions apply).';
  }
  if (/no[\s-]?ball/i.test(q) && /free\s*hit|every\s+no/i.test(q)) {
    return hi
      ? 'सीमित ओवर क्रिकेट में ज्यादातर फ्रंट-फुट नो-बॉल के बाद फ्री हिट मिलती है; कुछ अन्य नो-बॉल पर प्लेटफॉर्म/नियम अलग हो सकते हैं।'
      : 'In limited-overs cricket a free hit usually follows a front-foot no-ball; other no-ball types can differ by competition rules.';
  }
  if (/what\s+is\s+a\s+no[\s-]?ball|no[\s-]?ball\s+in\s+cricket|explain.{0,20}no[\s-]?ball/i.test(q)) {
    return hi
      ? 'नो-बॉल अवैध डिलीवरी है (जैसे फ्रंट फुट लाइन पार)। अतिरिक्त रन मिलता है और आमतौर पर गेंद दोबारा डालनी होती है।'
      : 'A no-ball is an illegal delivery (e.g. front foot over the crease). It usually costs an extra and the ball is bowled again.';
  }
  if (/wide\s+ball|is\s+a\s+wide/i.test(q)) {
    return hi
      ? 'वाइड पर 1 अतिरिक्त रन मिलता है और गेंद ओवर में गिनी नहीं जाती — दोबारा डालनी होती है।'
      : 'A wide costs 1 extra and does not count as one of the 6 balls — it is re-bowled.';
  }
  if (/free\s*hit/i.test(q)) {
    return hi
      ? 'फ्री हिट पर बल्लेबाज को कैच/बोल्ड आदि से आउट नहीं किया जा सकता (रन-आउट आदि कुछ तरीकों से हो सकता है)।'
      : 'On a free hit the batter cannot be out caught/bowled etc. in the usual ways (run out and some dismissals still apply).';
  }
  if (/fielders?.{0,40}outside.{0,20}(?:circle|powerplay)|powerplay.{0,40}fielder/i.test(q)) {
    return hi
      ? 'T20/ODI पावरप्ले में आमतौर पर सर्कल के बाहर अधिकतम 2 फील्डर रखे जा सकते हैं (नियम संस्करण से बदल सकते हैं)।'
      : 'In T20/ODI powerplay, usually a maximum of 2 fielders may be outside the 30-yard circle (rules can vary by competition).';
  }
  if (/maximum.{0,30}overs?.{0,30}bowler|bowler.{0,30}(?:bowl|can).{0,20}(?:10|maximum|max).{0,15}over/i.test(q) && /\bodi\b/i.test(q)) {
    return hi
      ? 'पुरुष ODI में एक गेंदबाज आमतौर पर अधिकतम 10 ओवर डाल सकता है।'
      : 'In men\'s ODIs a bowler can usually bowl a maximum of 10 overs.';
  }
  if (/maximum.{0,30}overs?.{0,30}bowler|bowler.{0,30}(?:bowl|can).{0,20}over/i.test(q) && /\bt20\b/i.test(q)) {
    return hi
      ? 'पुरुष T20 में एक गेंदबाज आमतौर पर अधिकतम 4 ओवर डाल सकता है।'
      : 'In men\'s T20 a bowler can usually bowl a maximum of 4 overs.';
  }
  if (/consecutive\s+overs|two\s+consecutive\s+overs/i.test(q)) {
    return hi
      ? 'एक ही गेंदबाज लगातार दो ओवर नहीं डाल सकता (नियमन सामान्य क्रिकेट में)।'
      : 'The same bowler cannot bowl two consecutive overs in a normal innings.';
  }
  if (/stumping.{0,40}run\s*out|difference.{0,40}stump/i.test(q)) {
    return hi
      ? 'स्टंपिंग: बल्लेबाज क्रीज से बाहर और गेंदबाजी विकेटकीपर द्वारा बेल गिराई जाती है। रन-आउट: रन लेते/लौटते समय किसी फील्डर द्वारा विकेट तोड़ी जाती है।'
      : 'Stumping: batter out of crease and the keeper breaks the stumps off a bowled ball. Run out: a fielder breaks the stumps while the batter is running or out of their ground.';
  }
  if (/hit\s+wicket/i.test(q)) {
    return hi
      ? 'हाँ — बल्लेबाज खुद बेल गिरा दे (शॉट/फीट से) तो हिट विकेट आउट हो सकता है।'
      : 'Yes — a batter can be out hit wicket if they break their own stumps while playing a shot or setting off.';
  }
  if (/dead\s+ball/i.test(q)) {
    return hi
      ? 'डेड बॉल पर खेल रुक जाता है — उस डिलीवरी पर आमतौर पर रन/विकेट नहीं गिने जाते (अंपायर कॉल)।'
      : 'Dead ball means play has stopped — runs/wickets from that delivery usually do not count (umpire\'s call).';
  }
  if (/retire\s+hurt/i.test(q)) {
    return hi
      ? 'हाँ — रिटायर हर्ट बल्लेबाज बाद में (सामान्यतः उपलब्ध पार्टनर के साथ) वापस आ सकता है।'
      : 'Yes — a batter who retires hurt may usually return later when a wicket falls (subject to Laws).';
  }

  // Light coaching tips (not match-specific).
  if (/improve.{0,20}batting\s+timing|batting\s+timing/i.test(q)) {
    return hi
      ? 'टाइमिंग के लिए सिर स्थिर रखें, गेंद को देर तक देखें, और नेट में एक ही लाइन के शॉट दोहराएँ — पावर से पहले संपर्क साफ़ करें।'
      : 'For timing: still head, watch the ball longer, and repeat one shot line in nets — clean contact before power.';
  }
  if (/play\s+fast\s+bowling|against\s+fast/i.test(q)) {
    return hi
      ? 'तेज़ गेंदबाजी पर बैक-फुट ट्रिगर जल्दी, छोटी लिफ्ट, और बॉडी के पास खेलें — जल्दी हाथ न फैलाएँ।'
      : 'Vs pace: trigger early onto the back foot when needed, short backlift, play close to the body — do not push hard hands.';
  }
  if (/play\s+a\s+yorker|how.{0,15}yorker/i.test(q)) {
    return hi
      ? 'यॉर्कर पर वजन आगे, बैट सीधा नीचे, टो/हील गार्ड — क्रॉस-बैट स्विंग से बचें।'
      : 'For a yorker: weight forward, bat straight down, dig it out — avoid a cross-bat swipe.';
  }
  if (/bat\s+in\s+the\s+death|death\s+overs/i.test(q) && /bat|how/i.test(q)) {
    return hi
      ? 'डेथ में klar targets चुनें (मिडविकट/कवर गैप), मिस-हित स्वीकार करें, और हर बॉल पर बाउंड्री न खोजें — 1–2 रन भी वैल्यू रखते हैं।'
      : 'In death overs pick clear hitting zones, accept mishits, and do not hunt a boundary every ball — singles still matter.';
  }

  return null;
}

/** When no tool matched — still guide the user (never a blank refuse for cricket-shaped asks). */
export function cricketCoverageGuide(language: 'en' | 'hi'): string {
  return language === 'hi'
    ? 'मैं लाइव स्कोर, Dream11/XI सुझाव, रिकॉर्ड/टूर्नामेंट, नियम और upcoming मैच बता सकता हूँ। लाइव सवाल के लिए मैच खोलें; Dream11 के लिए टीमें लिखें (जैसे Aus vs Eng); रिकॉर्ड के लिए खिलाड़ी/IPL/वर्ल्ड कप पूछें।'
    : 'I can help with live scores, Dream11/XI ideas, records/tournaments, rules, and upcoming matches. Open a match for live asks; name both teams for Dream11 (e.g. Aus vs Eng); ask a player/IPL/World Cup for records.';
}

export function guessEvent(question: string): string | null {
  // T20 World Cup (English, typo "word cup", Hindi विश्व कप with T20).
  if (
    /t20\s*wor[ld]d?\s*cup|t20\s*word\s*cup|world\s*t20|टी\s*20\s*विश्व|टी20\s*विश्व|विश्व\s*कप.{0,12}टी\s*20|टी\s*20.{0,12}विश्व\s*कप/i.test(
      question,
    )
  ) {
    return 'World Cup';
  }
  if (/world\s*cup|word\s*cup|\bwc\b|विश्व\s*कप/i.test(question)) return 'World Cup';
  if (/asia\s*cup|एशिया\s*कप/i.test(question)) return 'Asia Cup';
  if (/champions\s*trophy|चैंपियंस\s*ट्रॉफी/i.test(question)) return 'Champions Trophy';
  if (/\bashes\b/i.test(question)) return 'The Ashes';
  // IPL + Hindi आयपीएल/आईपीएल + typo "ip 2026".
  if (/\bipl\b|आयपीएल|आईपीएल|आई\s*पी\s*एल|\bip\b(?=\s*\d{4})/i.test(question)) {
    return 'Indian Premier League';
  }
  return null;
}

export function guessFormat(question: string): 'T20' | 'ODI' | 'Test' | null {
  if (/\btests?\b|ashes/i.test(question)) return 'Test';
  if (
    /t20\s*wor[ld]d?\s*cup|t20\s*word\s*cup|world\s*t20|t20i|\bt20\b|टी\s*20|टी20|\bipl\b|आयपीएल|आईपीएल|\bip\b(?=\s*\d{4})/i.test(
      question,
    )
  ) {
    return 'T20';
  }
  // Bare "WC" / "world cup" / Hindi विश्व कप without T20 → ODI World Cup.
  if (/\bodi\b|one[\s-]?day|world\s*cup|word\s*cup|\bwc\b|विश्व\s*कप|asia\s*cup|champions\s*trophy/i.test(question)) {
    return 'ODI';
  }
  return null;
}

export function guessYear(question: string): number | null {
  const match = /\b(19|20)\d{2}\b/.exec(question);
  if (!match) return null;
  const year = Number(match[0]);
  return year >= 1877 && year <= 2100 ? year : null;
}

export function guessGender(question: string): 'male' | 'female' | null {
  if (/women'?s|female|\bwomen\b|महिला/i.test(question)) return 'female';
  // "Mens" / "men's" / "पुरुष" — not just bare "men" inside other words.
  if (/men'?s|\bmens?\b|\bmale\b|पुरुष/i.test(question)) return 'male';
  return null;
}

function wantsLiveRequiredRate(question: string): boolean {
  return REQUIRED_RATE_LIVE.test(question);
}

function wantsPlayerHistory(question: string): boolean {
  if (wantsPersonalBio(question)) return false;
  if (wantsLiveRequiredRate(question)) return false;
  if (NEXT_WICKET_WORDS.test(question)) return false;
  if (WIN_PROB_WORDS.test(question) || TOSS_WORDS.test(question) || CHASE_POSSIBLE_WORDS.test(question)) return false;
  if (FANTASY_WORDS.test(question) || RULES_WORDS.test(question) || TOURNAMENT_META_WORDS.test(question)) return false;
  if (LIVE_MATCHES_WORDS.test(question) || UPCOMING_MATCHES_WORDS.test(question)) return false;
  if (wantsFormatLeaders(question)) return false;
  if (
    TARGET_WORDS.test(question) ||
    CHASE_FINISH_WORDS.test(question) ||
    PROJECT_SCORE_WORDS.test(question) ||
    NEXT_OVERS_WORDS.test(question) ||
    LAST_OVERS_WORDS.test(question) ||
    OVERS_LEFT_WORDS.test(question)
  ) {
    return false;
  }
  // Tournament winner / final result questions are not player lookups.
  if (wantsEventResults(question) || wantsEventTitles(question) || wantsEventLeaders(question)) return false;
  const name = guessPlayerName(question);
  if (!name) return false;
  // Reject garbage names from template questions ("Specified Format", "S Result").
  if (/^(Specified|Available|International|Distinguish|Compare|Two|Most|Wicketkeepers|Top|Sabse|Player|Konsa|Kaunsa)\b/i.test(name)) return false;
  if (TOP_BATTER_FORM_ASK.test(question) || FIXTURE_PLAYER_FORM_WORDS.test(question)) return false;
  return PLAYER_HISTORY_WORDS.test(question) || EVENT_WORDS.test(question) || /centur|hundred|\b100\b|wickets?/i.test(question);
}

function wantsEventTitles(question: string): boolean {
  // "How many matches in a World Cup?" is structure meta, not trophy count.
  if (TOURNAMENT_META_WORDS.test(question)) return false;
  // "kal SL vs Pak details" is a finished fixture, not trophy titles.
  if (RECENT_MATCH_WORDS.test(question) && guessTeamPair(question)) return false;
  return EVENT_TITLES_WORDS.test(question) && (!!guessEvent(question) || EVENT_WORDS.test(question) || /\bipl\b|आयपीएल|आईपीएल/i.test(question));
}

function wantsEventResults(question: string): boolean {
  if (wantsEventTitles(question)) return false;
  return (
    EVENT_WINNER_WORDS.test(question) &&
    !!guessEvent(question) &&
    !EVENT_LEADER_RUNS.test(question) &&
    !EVENT_LEADER_WICKETS.test(question)
  );
}

function wantsEventLeaders(
  question: string,
): 'batting' | 'bowling' | 'runs_conceded' | 'sixes' | 'fours' | 'hundreds' | null {
  if (!guessEvent(question) && !EVENT_WORDS.test(question)) return null;
  if (EVENT_LEADER_HUNDREDS.test(question)) return 'hundreds';
  if (EVENT_LEADER_CONCEDED.test(question)) return 'runs_conceded';
  if (EVENT_LEADER_SIXES.test(question)) return 'sixes';
  if (EVENT_LEADER_FOURS.test(question)) return 'fours';
  if (EVENT_LEADER_WICKETS.test(question)) return 'bowling';
  if (EVENT_LEADER_RUNS.test(question)) return 'batting';
  return null;
}

function wantsEventStandings(question: string): boolean {
  return EVENT_STANDINGS_WORDS.test(question) && (!!guessEvent(question) || EVENT_WORDS.test(question));
}

function iplArgs(question: string): Record<string, unknown> {
  const event = guessEvent(question) ?? 'Indian Premier League';
  const args: Record<string, unknown> = { event };
  const year = guessYear(question);
  const format = guessFormat(question) ?? (/indian premier league|\bipl\b/i.test(event) ? 'T20' : null);
  const gender = guessGender(question);
  if (year) args.year = year;
  if (format) args.format = format;
  if (gender) args.gender = gender;
  return args;
}

/** "Next N overs" only — must NOT match "first 6 overs" / powerplay. */
function guessNextOvers(question: string): number | null {
  if (FIRST_OVERS_WORDS.test(question) && !/(?:next|coming|agle|agli|अगले)/i.test(question)) return null;
  const m =
    /(?:next|coming|agle|agli)\s*(\d{1,2})\s*overs?|runs?\s+in\s+(?:the\s+)?next\s+(\d{1,2})\s*overs?|अगले\s*(\d{1,2})\s*ओवर/i.exec(
      question,
    );
  if (!m) return null;
  const n = Number(m[1] || m[2] || m[3]);
  return n >= 1 && n <= 20 ? n : null;
}

function guessNextBalls(question: string): number | null {
  const m =
    /(?:next|coming|agle|agli)\s*(\d{1,2})\s*balls?|runs?\s+in\s+(?:the\s+)?next\s+(\d{1,2})\s*balls?|अगले\s*(\d{1,2})\s*गेंद/i.exec(
      question,
    );
  if (!m) return null;
  const n = Number(m[1] || m[2] || m[3]);
  return n >= 1 && n <= 120 ? n : null;
}

/** Max first-N ask (ODI 50; Tests often ask day milestones like first 90). */
export const MAX_FIRST_OVERS_ASK = 150;

/** First N overs / powerplay length for THIS innings. */
export function guessFirstOvers(question: string): number | null {
  const q = question.trim();
  // Full innings projection ("50 overs me kitane run") stays on project_score — not first-N.
  if (/\b(?:50|20)\s*overs?\s*me\b/i.test(q) && !/(?:first|pehle|pahale|पहले)/i.test(q)) {
    return null;
  }
  if (!FIRST_OVERS_WORDS.test(q) && !FIRST_N_RUNS_ASK.test(q)) return null;
  const numbered =
    /(?:first|pehle|pahale|pehla|starting|opening|initial|पहले)\s*(\d{1,3})\s*overs?|(\d{1,3})\s*overs?\s*(?:me|mein|में)?\s*(?:kitn|run|bane|bana|paye|payegi)|पहले\s*(\d{1,3})|(\d{1,3})\s*over(?:s)?\s*(?:me|mein|में)\s*kitn/i.exec(
      q,
    );
  if (numbered) {
    const n = Number(numbered[1] || numbered[2] || numbered[3] || numbered[4]);
    // ODI chips ask 30/40/50; Tests ask ~90 — never silently fall back to 6.
    if (Number.isFinite(n) && n >= 1) return Math.min(MAX_FIRST_OVERS_ASK, Math.floor(n));
  }
  // Bare "powerplay" / "first power play" → T20 default 6 (tool may refine via match type).
  if (/power\s*play|powerplay|पावर/i.test(q)) return 6;
  return null;
}

/** Team alias mentioned in a live ask ("ind pahale 6", "NZ 50 overs"). */
export function guessMentionedTeamAlias(question: string): string | null {
  const q = question.toLowerCase();
  const patterns: Array<{ re: RegExp; alias: string }> = [
    { re: /\b(?:new\s*zealand|nz)\b|न्यू\s*ज़ीलैंड|न्यूजीलैंड/, alias: 'nz' },
    { re: /\b(?:india|ind|bharat)\b|भारत|इंडिया/, alias: 'ind' },
    { re: /\b(?:australia|aus)\b|ऑस्ट्रेलिया/, alias: 'aus' },
    { re: /\b(?:england|eng)\b|इंग्लैंड/, alias: 'eng' },
    { re: /\b(?:pakistan|pak)\b|पाकिस्तान/, alias: 'pak' },
    { re: /\b(?:south\s*africa|sa)\b|दक्षिण\s*अफ्रीका/, alias: 'sa' },
    { re: /\b(?:west\s*indies|wi)\b|वेस्ट\s*इंडीज/, alias: 'wi' },
    { re: /\b(?:sri\s*lanka|shrilanka|sl)\b|श्रीलंका|श्री\s*लंका/, alias: 'sl' },
    { re: /\b(?:bangladesh|ban)\b|बांग्लादेश/, alias: 'ban' },
    { re: /\b(?:afghanistan|afg)\b|अफगानिस्तान/, alias: 'afg' },
  ];
  for (const p of patterns) {
    if (p.re.test(q)) return p.alias;
  }
  return null;
}

function wantsBowlingStats(question: string): boolean {
  return /\bwickets?\b|\bwkts?\b|bowling|economy|spell|विकेट|गेंदबाज/i.test(question);
}

function wantsHundredStats(question: string): boolean {
  return /centur(?:y|ies)|centry|hundreds?|\b100s?\b|शतक/i.test(question);
}

type Lang = 'en' | 'hi';

interface Parsed {
  question: string;
  matchId: string | null;
  lang: Lang;
  toolMessages: Array<{ name: string; data: Record<string, unknown> }>;
}

function parse(messages: LlmMessage[]): Parsed {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content as string).join('\n');
  const user = [...messages].reverse().find((m) => m.role === 'user');
  const matchId = /viewing match (\d{1,10})/.exec(system)?.[1] ?? null;
  const toolMessages = messages
    .filter((m): m is Extract<LlmMessage, { role: 'tool' }> => m.role === 'tool')
    .map((m) => {
      try {
        return { name: m.name, data: JSON.parse(m.content) as Record<string, unknown> };
      } catch {
        return { name: m.name, data: { error: 'unreadable' } };
      }
    });
  return {
    question: (user?.content as string) ?? '',
    matchId,
    lang: /Reply language: Hindi/.test(system) ? 'hi' : 'en',
    toolMessages,
  };
}

function wantsFormatLeaders(question: string): { format: 'T20' | 'ODI' | 'Test'; kind: 'batting' | 'bowling' } | null {
  if (!TOP_FORMAT_PLAYERS_WORDS.test(question) && !/top\s+(?:batters?|batsmen|bowlers?)\s+(?:in|of)\s+(?:t20|odi|test)/i.test(question)) {
    return null;
  }
  const format = guessFormat(question);
  if (!format) return null;
  const kind = /bowl|wicket|गेंदबाज|विकेट/i.test(question) ? 'bowling' : 'batting';
  return { format, kind };
}

function guessUpcomingTeam(question: string): string | null {
  if (/\bindia(?:n)?\b|\bind\b|bharat|भारत|इंडिया/i.test(question)) return 'India';
  if (/\baustralia\b|\baus\b|ऑस्ट्रेलिया/i.test(question)) return 'Australia';
  if (/\bengland\b|\beng\b|इंग्लैंड/i.test(question)) return 'England';
  if (/\bpakistan\b|\bpak\b|पाकिस्तान/i.test(question)) return 'Pakistan';
  return null;
}

function planHistory(p: Parsed, available: Set<string>): LlmToolCall[] {
  const call = (name: string, args: Record<string, unknown>): LlmToolCall[] =>
    available.has(name) ? [{ id: 'mock_1', name, arguments: JSON.stringify(args) }] : [];
  const formatLeaders = wantsFormatLeaders(p.question);
  if (formatLeaders) {
    if (available.has('get_icc_rankings')) {
      const gender = guessGender(p.question) ?? 'male';
      return call('get_icc_rankings', {
        format: formatLeaders.format,
        kind: formatLeaders.kind === 'bowling' ? 'bowling' : 'batting',
        gender,
        limit: 5,
      });
    }
    return call('get_format_leaders', formatLeaders);
  }
  const leaderKind = wantsEventLeaders(p.question);
  if (leaderKind) {
    return call('get_event_leaders', { ...iplArgs(p.question), kind: leaderKind });
  }
  if (EVENT_AWARDS_WORDS.test(p.question) && available.has('get_event_awards') && (guessEvent(p.question) || EVENT_WORDS.test(p.question))) {
    return call('get_event_awards', iplArgs(p.question));
  }
  if (EVENT_PHASE_WORDS.test(p.question) && available.has('get_event_phase_stats') && (guessEvent(p.question) || EVENT_WORDS.test(p.question))) {
    const q = p.question;
    const phase = /death/i.test(q) ? 'death' : /powerplay/i.test(q) ? 'powerplay' : /middle/i.test(q) ? 'middle' : 'all';
    const resultFilter = /matches?\s+won|while\s+winning|in\s+wins/i.test(q)
      ? 'won'
      : /matches?\s+lost|while\s+losing|in\s+losses/i.test(q)
        ? 'lost'
        : 'all';
    const stage = /playoffs?|knockout|final|qualifier|eliminator/i.test(q) ? 'playoffs' : 'all';
    const subject = /batter|batsman|bowler|player/i.test(q) && !/which\s+team/i.test(q) ? 'batter' : 'team';
    return call('get_event_phase_stats', { ...iplArgs(q), phase, resultFilter, stage, subject });
  }
  if (EVENT_EXTREMES_WORDS.test(p.question) && available.has('get_event_extremes') && (guessEvent(p.question) || EVENT_WORDS.test(p.question))) {
    return call('get_event_extremes', iplArgs(p.question));
  }
  if (EVENT_MATCH_WORDS.test(p.question) && available.has('get_event_team_matches')) {
    const teams = TEAMS_VS.exec(p.question);
    const against = /([A-Z][\w']*(?:\s+[A-Z][\w']*){0,4})\s+(?:against|vs\.?|versus)\s+([A-Z][\w']*(?:\s+[A-Z][\w']*){0,4})/i.exec(
      p.question,
    );
    const pair = teams ?? against;
    if (pair) {
      const clean = (team: string) =>
        team.replace(/\s+(?:'s|IPL|in|match|the|of).*$/i, '').replace(/\s+'s$/i, '').trim();
      return call('get_event_team_matches', {
        ...iplArgs(p.question),
        team1: clean(pair[1]),
        team2: clean(pair[2]),
      });
    }
  }
  if (wantsEventStandings(p.question) && available.has('get_event_standings')) {
    return call('get_event_standings', iplArgs(p.question));
  }
  if (wantsEventTitles(p.question) && available.has('get_event_titles')) {
    const args = iplArgs(p.question);
    if (!args.event) args.event = 'Indian Premier League';
    return call('get_event_titles', args);
  }
  if (wantsEventResults(p.question)) {
    const event = guessEvent(p.question);
    if (event) {
      const args = iplArgs(p.question);
      if (/icc|men|odi|wc/i.test(p.question) && !args.gender && !/\bipl\b/i.test(p.question)) args.gender = 'male';
      return call('get_event_results', args);
    }
  }
  if (HEAD_TO_HEAD_WORDS.test(p.question)) {
    // Prefer live match teams when a match is open (handles INDA-W / short codes).
    if (p.matchId) return call('get_head_to_head', { matchId: p.matchId });
    const teams =
      TEAMS_VS.exec(p.question) ??
      /([A-Za-z][\w.'-]{0,32})\s+(?:और|vs\.?|v|versus|बनाम)\s+([A-Za-z][\w.'-]{0,32})/i.exec(p.question);
    const clean = (team: string) =>
      team
        .replace(/\s+(?:T20I?|ODI|Tests?|Head|H2H|का|की|के|हेड|टू).*$/i, '')
        .replace(/[.\-]+$/g, '')
        .trim();
    if (teams) return call('get_head_to_head', { team1: clean(teams[1]), team2: clean(teams[2]) });
  }
  if (wantsPitchAsk(p.question)) {
    // Prefer live Latiyal pitch/venue tool; archive venue history is a fallback only.
    if (available.has('get_pitch_conditions')) {
      return call('get_pitch_conditions', p.matchId ? { matchId: p.matchId } : {});
    }
    if (p.matchId) return call('get_venue_history', { matchId: p.matchId });
  }
  if (VENUE_WORDS.test(p.question) && p.matchId && !wantsPitchAsk(p.question)) {
    return call('get_venue_history', { matchId: p.matchId });
  }
  if (wantsPlayerHistory(p.question)) {
    const name = guessPlayerName(p.question);
    if (name) {
      const args: Record<string, unknown> = { name };
      const cleaned = sanitizeArchiveEvent(guessEvent(p.question), guessFormat(p.question));
      const year = guessYear(p.question);
      // Default men's internationals unless the ask names women.
      const gender = guessGender(p.question) ?? 'male';
      if (cleaned.format) args.format = cleaned.format;
      if (cleaned.event) args.event = cleaned.event;
      args.gender = gender;
      if (year) args.year = year;
      return call('get_player_history', args);
    }
  }
  return [];
}

/**
 * Deterministic tool plan for a question. Used by the mock provider and as a safety net
 * when a real LLM returns no tool calls (common with Groq + many tools).
 * When `strict`, never falls back to get_live_matches — returns [] if nothing matches.
 */
export function planAskTools(
  questionRaw: string,
  matchId: string | null,
  available: Set<string>,
  opts: { strict?: boolean } = {},
): LlmToolCall[] {
  const question = normalizeAskQuestion(questionRaw);
  const p: Parsed = { question, matchId, lang: 'en', toolMessages: [] };
  // Match-winner BEFORE fantasy/toss — "kon jitega" must never become toss or Dream11.
  // Tournament "who win the 2024 world cup" stays on event results.
  if (
    wantsWinAsk(p.question) &&
    !(guessEvent(p.question) && !p.matchId) &&
    (available.has('get_win_probability') || available.has('get_match'))
  ) {
    // Who-wins / win-chance / strong position → win% only (innings decides % vs team name).
    if (wantsMatchWinOutlook(p.question) && available.has('get_win_probability')) {
      if (p.matchId) {
        return [
          {
            id: 'mock_1',
            name: 'get_win_probability',
            arguments: JSON.stringify({ matchId: p.matchId }),
          },
        ];
      }
      const pair = guessTeamPair(p.question);
      if (pair) {
        return [
          {
            id: 'mock_1',
            name: 'get_win_probability',
            arguments: JSON.stringify({ team1: pair[0], team2: pair[1] }),
          },
        ];
      }
      return [
        {
          id: 'mock_1',
          name: 'get_win_probability',
          arguments: '{}',
        },
      ];
    }
    if (p.matchId) {
      const calls: LlmToolCall[] = [];
      if (available.has('get_match')) {
        calls.push({ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) });
      }
      if (available.has('get_win_probability')) {
        calls.push({
          id: `mock_${calls.length + 1}`,
          name: 'get_win_probability',
          arguments: JSON.stringify({ matchId: p.matchId }),
        });
      }
      if (calls.length) return calls;
    }
    const pair = guessTeamPair(p.question);
    if (pair && available.has('get_win_probability')) {
      return [
        {
          id: 'mock_1',
          name: 'get_win_probability',
          arguments: JSON.stringify({ team1: pair[0], team2: pair[1] }),
        },
      ];
    }
  }
  // Dream11 / fantasy XI / "top 11" / kon jada run|wicket — before event titles / leaders.
  // Toss + fantasy are usually pre-match; prefer upcoming fixture resolution inside the tools.
  if (wantsFantasyXi(p.question) && available.has('suggest_fantasy_xi')) {
    const pair = guessTeamPair(p.question);
    const oneTeam = pair ? null : guessFantasyTeam(p.question);
    const ilt = wantsIltLeagueAsk(p.question);
    const format =
      guessFormat(p.question) ??
      (ilt ||
      (pair && /women|scorchers|heat|wbbl|wpl|u19|emirates|warriors|capitals|vipers|giants|knight/i.test(`${pair[0]} ${pair[1]}`))
        ? 'T20'
        : oneTeam && /women|u19|scorchers|heat/i.test(oneTeam)
          ? 'T20'
          : null);
    const args: Record<string, unknown> = {};
    if (p.matchId) args.matchId = p.matchId;
    if (pair) {
      args.team1 = pair[0];
      args.team2 = pair[1];
    } else if (oneTeam) {
      args.team1 = oneTeam;
    }
    if (format) args.format = format;
    if (ilt) args.leagueHint = 'ILT20';
    // Team total "kitane run marega" stays on project_score; player "kon jada run marega" is batter focus.
    if (TOP_BOWLER_FORM_ASK.test(p.question)) args.focus = 'bowler';
    else if (TOP_BATTER_FORM_ASK.test(p.question)) args.focus = 'batter';
    return [{ id: 'mock_1', name: 'suggest_fantasy_xi', arguments: JSON.stringify(args) }];
  }
  // Pitch / ground conditions for this match (Latiyal venue + scoring pattern).
  if ((wantsPitchAsk(p.question) || wantsGroundTeamInfo(p.question)) && available.has('get_pitch_conditions')) {
    const args: Record<string, unknown> = {};
    if (p.matchId) args.matchId = p.matchId;
    const league = guessLeagueAsk(p.question);
    if (league && !p.matchId) args.league = league;
    if (wantsGroundTeamInfo(p.question)) args.includeTeams = true;
    return [{ id: 'mock_1', name: 'get_pitch_conditions', arguments: JSON.stringify(args) }];
  }
  const rate = rateQuestion(p.question);
  if (rate) {
    const unit = rate.unit.toLowerCase();
    const isBalls = unit.startsWith('ball') || unit.startsWith('गेंद');
    const args = isBalls
      ? { runsNeeded: rate.runs, ballsRemaining: Number(rate.amount) }
      : { runsNeeded: rate.runs, oversRemaining: rate.amount };
    return [{ id: 'mock_1', name: 'calculate_required_rate', arguments: JSON.stringify(args) }];
  }
  // Language switch with a match open → re-summarize live score in the requested language.
  if (p.matchId && wantsLanguageSwitch(p.question) && available.has('get_match')) {
    return [{ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) }];
  }
  // Live intents before history — Hinglish "next wicket kb hogi" must not become a player name.
  if (p.matchId && wantsLiveRequiredRate(p.question)) {
    return [{ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) }];
  }
  // "target kitna mila aur run rate kya chahiye" → live chase status, not project_score.
  if (p.matchId && LIVE_TARGET_STATUS_WORDS.test(p.question) && available.has('get_match')) {
    return [{ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) }];
  }
  // "Kitane over me target complete" → live chase ballsRemaining (not project_score session tip).
  if (p.matchId && CHASE_FINISH_WORDS.test(p.question) && available.has('get_match')) {
    return [{ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) }];
  }
  // "Target chase ho sakata / run ho sakate" → live chase outlook (+ win% if available).
  if (p.matchId && CHASE_POSSIBLE_WORDS.test(p.question) && available.has('get_match')) {
    const calls: LlmToolCall[] = [{ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) }];
    if (available.has('get_win_probability')) {
      calls.push({ id: 'mock_2', name: 'get_win_probability', arguments: JSON.stringify({ matchId: p.matchId }) });
    }
    return calls;
  }
  if (p.matchId && NEXT_WICKET_WORDS.test(p.question)) {
    const calls: LlmToolCall[] = [{ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) }];
    if (available.has('get_recent_commentary')) {
      calls.push({ id: 'mock_2', name: 'get_recent_commentary', arguments: JSON.stringify({ matchId: p.matchId, limit: 6 }) });
    }
    return calls;
  }
  // Win% already handled near the top (before fantasy/toss).
  // Overs left / last N overs of THIS innings — live match tools only.
  if (p.matchId && OVERS_LEFT_WORDS.test(p.question) && available.has('get_match')) {
    return [{ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) }];
  }
  if (p.matchId && LAST_OVERS_WORDS.test(p.question)) {
    const calls: LlmToolCall[] = [];
    if (available.has('get_match')) {
      calls.push({ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) });
    }
    if (available.has('get_recent_commentary')) {
      calls.push({
        id: `mock_${calls.length + 1}`,
        name: 'get_recent_commentary',
        arguments: JSON.stringify({ matchId: p.matchId, limit: 12 }),
      });
    }
    if (calls.length) return calls;
  }
  // First N overs / "10 over me kitne run banege" — BEFORE project_score
  // (old bug: project_score matched "N overs me kitn" and answered as a chase/target).
  const firstOvers = guessFirstOvers(p.question);
  if (
    available.has('get_first_overs_score') &&
    (FIRST_OVERS_WORDS.test(p.question) || FIRST_N_RUNS_ASK.test(p.question) || firstOvers != null)
  ) {
    const teamHint = guessMentionedTeamAlias(p.question);
    if (p.matchId) {
      return [
        {
          id: 'mock_1',
          name: 'get_first_overs_score',
          arguments: JSON.stringify({
            matchId: p.matchId,
            overs: firstOvers ?? 6,
            ...(teamHint ? { teamHint } : {}),
          }),
        },
      ];
    }
    // No open match: resolve via named side ("shrilanka … 10 over").
    if (teamHint || guessTeamPair(p.question)) {
      const pair = guessTeamPair(p.question);
      const args: Record<string, unknown> = {
        overs: firstOvers ?? 6,
        ...(teamHint ? { teamHint } : {}),
      };
      if (pair) {
        args.team1 = pair[0];
        args.team2 = pair[1];
      }
      return [{ id: 'mock_1', name: 'get_first_overs_score', arguments: JSON.stringify(args) }];
    }
  }
  // "NZ 50 overs me kitane run" / projected total / target — after first-N routing.
  if (
    p.matchId &&
    available.has('project_score') &&
    !CHASE_POSSIBLE_WORDS.test(p.question) &&
    !LIVE_TARGET_STATUS_WORDS.test(p.question) &&
    !FIRST_OVERS_WORDS.test(p.question) &&
    !FIRST_N_RUNS_ASK.test(p.question) &&
    (TARGET_WORDS.test(p.question) || PROJECT_SCORE_WORDS.test(p.question))
  ) {
    const teamHint = guessMentionedTeamAlias(p.question);
    return [
      {
        id: 'mock_1',
        name: 'project_score',
        arguments: JSON.stringify({ matchId: p.matchId, ...(teamHint ? { teamHint } : {}) }),
      },
    ];
  }
  // Live projections / target BEFORE archive — never treat "BAN reach" as a player name.
  const nextBalls = guessNextBalls(p.question);
  if (p.matchId && available.has('project_next_overs') && (NEXT_BALLS_WORDS.test(p.question) || nextBalls)) {
    return [
      {
        id: 'mock_1',
        name: 'project_next_overs',
        arguments: JSON.stringify({ matchId: p.matchId, balls: nextBalls ?? 12 }),
      },
    ];
  }
  const nextOvers = guessNextOvers(p.question);
  if (p.matchId && available.has('project_next_overs') && (NEXT_OVERS_WORDS.test(p.question) || nextOvers)) {
    return [
      {
        id: 'mock_1',
        name: 'project_next_overs',
        arguments: JSON.stringify({ matchId: p.matchId, overs: nextOvers ?? 6 }),
      },
    ];
  }
  if (p.matchId && TARGET_WORDS.test(p.question) && available.has('get_match')) {
    return [{ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) }];
  }
  // Personal/family bio (child/wife name) — not archive stats; empty plan → DeepSeek gap-fill.
  if (wantsPersonalBio(p.question)) {
    return [];
  }
  // Toss without needing an open match: resolve via matchId and/or named teams (never recent-results).
  // Always attach team pair when present — upcoming matchId often 404s on getMatch.
  if (TOSS_WORDS.test(p.question) && available.has('get_toss_prediction')) {
    const pair = guessTeamPair(p.question);
    if (p.matchId || pair) {
      const args: Record<string, unknown> = {};
      if (p.matchId) args.matchId = p.matchId;
      if (pair) {
        args.team1 = pair[0];
        args.team2 = pair[1];
      }
      return [{ id: 'mock_1', name: 'get_toss_prediction', arguments: JSON.stringify(args) }];
    }
    if (available.has('get_live_matches')) {
      return [{ id: 'mock_1', name: 'get_live_matches', arguments: '{}' }];
    }
  }
  // League fixture ask ("bigbash 1st match info", "only bigbash") → just that league / that one match.
  if (wantsLeagueMatchInfo(p.question) && available.has('get_live_matches')) {
    const args: Record<string, unknown> = { league: guessLeagueAsk(p.question) };
    const ordinal = guessMatchOrdinal(p.question);
    if (ordinal) args.index = ordinal;
    return [{ id: 'mock_1', name: 'get_live_matches', arguments: JSON.stringify(args) }];
  }
  // Upcoming before live — "Indian upcoming ODI" must never fall through to the live Test board.
  if (UPCOMING_MATCHES_WORDS.test(p.question) && available.has('get_upcoming_matches')) {
    const team = guessUpcomingTeam(p.question);
    // Prefer explicit format in the ask ("upcoming ODI") over IPL/WC defaults from guessFormat.
    const format = /\bodi\b|one[\s-]?day/i.test(p.question)
      ? 'ODI'
      : /\bt20\b|t20i/i.test(p.question)
        ? 'T20'
        : /\btests?\b/i.test(p.question)
          ? 'Test'
          : null;
    // Default men's senior internationals — "भारत के upcoming मैच" must not lead with Women.
    const gender = guessGender(p.question) ?? 'male';
    const args: Record<string, unknown> = { seniorOnly: true, gender };
    if (team) args.team = team;
    if (format) args.format = format;
    return [{ id: 'mock_1', name: 'get_upcoming_matches', arguments: JSON.stringify(args) }];
  }
  // Live / recent lists — no open match required (home chips + "kal SL vs Pak").
  if (LIVE_MATCHES_WORDS.test(p.question) && available.has('get_live_matches')) {
    return [{ id: 'mock_1', name: 'get_live_matches', arguments: '{}' }];
  }
  // Finished fixture asks: "kal SL vs Pak", "how win SL vs pak match" — never event_titles / needs_match.
  // Do not steal live "kaun jitega" match-win asks (those use get_win_probability).
  if (available.has('get_recent_matches') && !TOSS_WORDS.test(p.question) && !wantsWinAsk(p.question)) {
    const pair = guessTeamPair(p.question);
    const wantsRecent =
      RECENT_MATCH_WORDS.test(p.question) ||
      (pair != null &&
        EVENT_WINNER_WORDS.test(p.question) &&
        !guessEvent(p.question) &&
        !/\bipl\b|world\s*cup|word\s*cup|विश्व/i.test(p.question));
    if (wantsRecent && pair) {
      return [
        {
          id: 'mock_1',
          name: 'get_recent_matches',
          arguments: JSON.stringify({ team1: pair[0], team2: pair[1], seniorOnly: true }),
        },
      ];
    }
    if (wantsRecent && !pair) {
      const team = guessUpcomingTeam(p.question);
      return [
        {
          id: 'mock_1',
          name: 'get_recent_matches',
          arguments: JSON.stringify({ ...(team ? { team } : {}), seniorOnly: true }),
        },
      ];
    }
  }
  // Archive only when this is clearly historical (and not a live projection / fantasy XI ask).
  if (!(p.matchId && isLiveMatchQuestion(p.question)) && !wantsFantasyXi(p.question)) {
    const history = planHistory(p, available);
    if (history.length > 0) return history;
  }
  // Do not fall back to the live match for archive player / tournament questions.
  if (
    wantsPlayerHistory(p.question) ||
    wantsEventResults(p.question) ||
    wantsEventTitles(p.question) ||
    wantsEventLeaders(p.question) ||
    wantsEventStandings(p.question) ||
    wantsFormatLeaders(p.question) ||
    wantsFantasyXi(p.question)
  ) {
    return [];
  }
  if (p.matchId) {
    if (opts.strict) {
      // Only force live match tools when the question clearly asks about this match.
      if (
        !SCORECARD_WORDS.test(p.question) &&
        !BATTER_WORDS.test(p.question) &&
        !COMMENTARY_WORDS.test(p.question) &&
        !/\b(score|this match|current|live)\b/i.test(p.question)
      ) {
        return [];
      }
    }
    const calls: LlmToolCall[] = [{ id: 'mock_1', name: 'get_match', arguments: JSON.stringify({ matchId: p.matchId }) }];
    if (SCORECARD_WORDS.test(p.question) || BATTER_WORDS.test(p.question)) {
      calls.push({ id: 'mock_2', name: 'get_scorecard', arguments: JSON.stringify({ matchId: p.matchId }) });
    }
    if (COMMENTARY_WORDS.test(p.question)) {
      calls.push({ id: 'mock_3', name: 'get_recent_commentary', arguments: JSON.stringify({ matchId: p.matchId, limit: 6 }) });
    }
    return calls;
  }
  // Named fixture ("ind vs sl", "india vssl") → that match only, never the whole live dump.
  if (!p.matchId && available.has('get_live_matches')) {
    const pair = guessTeamPair(p.question);
    if (pair) {
      return [
        {
          id: 'mock_1',
          name: 'get_live_matches',
          arguments: JSON.stringify({ team1: pair[0], team2: pair[1] }),
        },
      ];
    }
    const one = guessMentionedTeamAlias(p.question);
    if (one && /over|run|score|match|मैच|ओवर|रन|स्कोर|innings|hand|panch|kitn/i.test(p.question)) {
      return [
        {
          id: 'mock_1',
          name: 'get_live_matches',
          arguments: JSON.stringify({ team: expandAskTeam(one) }),
        },
      ];
    }
  }
  if (opts.strict) return [];
  return [{ id: 'mock_1', name: 'get_live_matches', arguments: '{}' }];
}

function plan(p: Parsed, available: Set<string>): LlmToolCall[] {
  return planAskTools(p.question, p.matchId, available);
}

const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));

/** Latiyal sometimes labels favourite as Draw/Tie — never surface that as "who will win". */
function isJunkFavourite(label: string): boolean {
  return /^(the\s+)?(draw|tie|tied|nr|n\/?r|no\s*result|abandoned|none|null|n\/a)$/i.test(label.trim());
}

function sanitizeFavouriteLabel(raw: unknown, matchTeams: unknown[] | undefined): string | null {
  const label = str(raw).trim();
  if (!label || isJunkFavourite(label)) return null;
  if (matchTeams?.length) {
    const allowed = matchTeams.map((t) => str(t).trim().toLowerCase()).filter(Boolean);
    if (allowed.length > 0 && !allowed.some((t) => t === label.toLowerCase() || label.toLowerCase().includes(t) || t.includes(label.toLowerCase()))) {
      // Favourite string not one of the match sides (and not empty) — still allow known team names from feed.
      // Only reject clear non-team junk; otherwise keep.
    }
  }
  return label;
}

function isChaseContext(m: Record<string, unknown>): boolean {
  const current = m.current as Record<string, unknown> | null | undefined;
  return m.chaseActive === true || (current?.runsRequired != null && current?.ballsRemaining != null);
}

/** Overs/balls remaining in the live innings (always include a number when known). */
function describeOversLeft(m: Record<string, unknown>, lang: Lang): string[] {
  const current = (m.current as Record<string, unknown> | null | undefined) ?? m;
  const ballsLeft = Number(current.ballsRemaining ?? m.ballsRemaining);
  const overs = str(current.overs ?? m.overs);
  const score = current.score ?? current.currentScore ?? m.currentScore;
  const wickets = current.wickets ?? m.wickets;
  const team = str(current.battingTeam ?? m.battingTeam);
  const lines: string[] = [];
  if (Number.isFinite(ballsLeft) && ballsLeft >= 0) {
    const ovLeft = `${Math.floor(ballsLeft / 6)}.${ballsLeft % 6}`;
    lines.push(
      lang === 'hi'
        ? `${team || 'Batting side'} के पास अभी लगभग ${ovLeft} ओवर (${str(ballsLeft)} गेंदें) बची हैं। स्कोर ${str(score)}/${str(wickets ?? '-')} (${overs} ov).`
        : `${team || 'Batting side'} have about ${ovLeft} overs left (${str(ballsLeft)} balls). Score ${str(score)}/${str(wickets ?? '-')} (${overs} ov).`,
    );
  } else {
    lines.push(
      lang === 'hi'
        ? `अभी ओवर बचे का exact आंकड़ा फीड में नहीं मिला। स्कोर: ${team} ${str(score)}/${str(wickets ?? '-')} (${overs} ov).`
        : `Exact overs remaining are not in the feed right now. Score: ${team} ${str(score)}/${str(wickets ?? '-')} (${overs} ov).`,
    );
  }
  return lines;
}

/** Soft "can they chase?" / match-position outlook — equation + batter, not a betting tip. */
function describeChasePossibleOutlook(m: Record<string, unknown>, lang: Lang): string[] {
  const current = (m.current as Record<string, unknown> | null | undefined) ?? m;
  const batsmen = (m.batsmen as Array<Record<string, unknown>> | undefined) ?? [];
  const bowler = m.bowler as Record<string, unknown> | null | undefined;
  const team = str(current.battingTeam ?? m.battingTeam);
  const target = m.target ?? current.target;
  const score = current.score ?? current.currentScore ?? m.currentScore;
  const wickets = current.wickets ?? m.wickets;
  const overs = current.overs ?? m.overs;
  const rr = Number(current.runRate ?? m.runRate);
  const need = Number(current.runsRequired ?? m.runsRequired);
  const ballsLeft = Number(current.ballsRemaining ?? m.ballsRemaining);
  const rrr = Number(current.requiredRunRate ?? m.requiredRunRate);
  const hi = lang === 'hi';

  // First innings / no chase equation — summarise position, do not claim chase is done.
  if (!isChaseContext(m) || !Number.isFinite(need)) {
    const wk = Number(wickets);
    const rrUse = Number.isFinite(rr) && rr > 0 ? rr : null;
    let position: string;
    if (Number.isFinite(wk) && wk <= 2 && rrUse != null && rrUse >= 7) {
      position = hi
        ? 'Pari filhaal strong lag rahi hai (wickets in hand + healthy RR) — baad me change ho sakti hai.'
        : 'They look well placed for now (wickets in hand + healthy rate) — that can still change later.';
    } else if (Number.isFinite(wk) && wk >= 5) {
      position = hi
        ? 'Wickets pressure me hain — situation tight lag rahi hai.'
        : 'Wickets are under pressure — the position looks tight.';
    } else {
      position = hi
        ? 'Live win% na ho to score, wickets aur run rate se andaaza lagayein.'
        : 'If live win% is missing, judge from score, wickets and run rate.';
    }
    const crease = batsmen
      .slice(0, 2)
      .map((b) => (b?.name ? `${str(b.name)} ${str(b.runs)}(${str(b.balls)})` : ''))
      .filter(Boolean)
      .join(hi ? ' aur ' : ' and ');
    return [
      bulletAnswer([
        { label: 'Current Status', text: position },
        {
          label: 'Score & Crease',
          text:
            `${team} ${str(score)}/${str(wickets ?? '-')} (${str(overs)} ov)` +
            (crease ? (hi ? `, crease par ${crease}` : `, at the crease ${crease}`) : '') +
            `.`,
        },
        ...(bowler?.name
          ? [
              {
                label: 'Bowling Pressure',
                text: hi
                  ? `${str(bowler.name)} pressure banaye rakh sakte hain.`
                  : `${str(bowler.name)} can keep the pressure on.`,
              },
            ]
          : []),
      ]),
    ];
  }

  if (need <= 0) {
    return [
      bulletAnswer([
        {
          label: 'Current Status',
          text: hi ? 'Chase already complete lagti hai / target touch ho chuka.' : 'Chase looks complete / target already reached.',
        },
      ]),
    ];
  }
  if (!Number.isFinite(ballsLeft) || ballsLeft <= 0) {
    return [
      bulletAnswer([
        {
          label: 'Current Status',
          text: hi
            ? `Target ${str(target)} — balls khatam, ${str(need)} runs baki the.`
            : `Target ${str(target)} — no balls left with ${str(need)} still needed.`,
        },
      ]),
    ];
  }

  const reqPerBall = Math.round((need / ballsLeft) * 100) / 100;
  const rrrUse = Number.isFinite(rrr) && rrr > 0 ? rrr : Math.round((need / (ballsLeft / 6)) * 100) / 100;
  const rrUse = Number.isFinite(rr) && rr > 0 ? rr : null;

  let verdict: string;
  if (rrUse != null && rrrUse <= rrUse * 1.08) {
    verdict = hi
      ? 'Haan, is pace se chase ho sakti hai — lekin last overs me pressure rahega.'
      : 'Yes, they are on track at this pace — but death overs will still be tense.';
  } else if (rrrUse <= 12) {
    verdict = hi
      ? 'Haan, target chase ho sakta hai, lekin yeh ek mushkil challenge hai.'
      : 'Yes, the target can be chased, but it is a tough challenge.';
  } else if (rrrUse <= 15) {
    verdict = hi
      ? 'Chase possible hai, lekin bahut tight — har ball matter karegi.'
      : 'Chase is possible but very tight — every ball matters.';
  } else {
    verdict = hi
      ? 'Bahut tough lag raha hai — RRR high hai, miracle finish chahiye.'
      : 'Looks very tough — required rate is high; need something special.';
  }

  const crease = batsmen
    .slice(0, 2)
    .map((b) => (b?.name ? `${str(b.name)} ${str(b.runs)}(${str(b.balls)})` : ''))
    .filter(Boolean)
    .join(hi ? ' aur ' : ' and ');

  return [
    bulletAnswer([
      { label: 'Current Status', text: verdict },
      {
        label: 'Score & Crease',
        text:
          `Score ${str(score)}/${str(wickets ?? '-')} (${str(overs)} ov), target ${str(target)}` +
          (crease ? (hi ? `, crease par ${crease}` : `, crease ${crease}`) : '') +
          `.`,
      },
      {
        label: 'Required Rate',
        text: hi
          ? `${team || 'Batting side'} ko ${str(need)} runs ${str(ballsLeft)} balls me chahiye (RRR ~${str(rrrUse)}, ~${str(reqPerBall)} per ball` +
            (rrUse != null ? `, RR ${str(rrUse)}` : '') +
            `).`
          : `${team || 'Batting side'} need ${str(need)} from ${str(ballsLeft)} balls (RRR ~${str(rrrUse)}, ~${str(reqPerBall)} per ball` +
            (rrUse != null ? `, RR ${str(rrUse)}` : '') +
            `).`,
      },
      {
        label: 'Bowling Pressure',
        text: bowler?.name
          ? hi
            ? `${str(bowler.name)} pressure banaye rakha hai — death overs me contest decide hoga. Ye betting advice nahi.`
            : `${str(bowler.name)} is keeping the pressure on — the death will decide it. Not betting advice.`
          : hi
            ? 'Bowlers pressure bana sakte hain — guarantee nahi.'
            : 'Bowlers can still create pressure — no guarantee.',
      },
    ]),
  ];
}

/** Chase: official target + balls left + optional overs-to-finish at current RR. */
function describeChaseTargetAnswer(m: Record<string, unknown>, lang: Lang, question: string): string[] {
  if (CHASE_POSSIBLE_WORDS.test(question)) {
    return describeChasePossibleOutlook(m, lang);
  }

  const current = (m.current as Record<string, unknown> | null | undefined) ?? m;
  const target = m.target ?? current.target;
  const score = current.currentScore ?? current.score ?? m.currentScore;
  const rr = current.runRate ?? m.runRate;
  const need = current.runsRequired ?? m.runsRequired;
  const ballsLeft = current.ballsRemaining ?? m.ballsRemaining;
  const lines: string[] = [];

  const ballsNum = ballsLeft != null ? Number(ballsLeft) : NaN;
  const needNum = need != null ? Number(need) : NaN;
  const rrNum = rr != null ? Number(rr) : NaN;
  const oversLeft =
    Number.isFinite(ballsNum) && ballsNum >= 0
      ? `${Math.floor(ballsNum / 6)}.${ballsNum % 6}`
      : null;

  if (CHASE_FINISH_WORDS.test(question) && Number.isFinite(needNum) && needNum > 0) {
    // Overs needed if they keep current RR (estimate only).
    const oversAtCurrentRr =
      Number.isFinite(rrNum) && rrNum > 0 ? Math.round((needNum / rrNum) * 10) / 10 : null;
    if (lang === 'hi') {
      lines.push(
        `Target ${str(target)}. Abhi ${str(score)}, ${str(need)} runs chahiye` +
          (oversLeft != null ? ` — ${str(ballsLeft)} balls (${oversLeft} overs) bachi hain` : '') +
          `.`,
      );
      if (oversAtCurrentRr != null) {
        lines.push(
          `Is RR (${str(rr)}) par roughly ${oversAtCurrentRr} overs me chase complete ho sakti hai — sirf estimate, wicket/RR change pe badal jayega.`,
        );
      }
    } else {
      lines.push(
        `Target ${str(target)}. Now ${str(score)}, need ${str(need)} more` +
          (oversLeft != null ? ` from ${str(ballsLeft)} balls (${oversLeft} overs)` : '') +
          `.`,
      );
      if (oversAtCurrentRr != null) {
        lines.push(
          `At current RR (${str(rr)}) the chase could finish in about ${oversAtCurrentRr} overs — estimate only; wickets/RR changes will move this.`,
        );
      }
    }
    return lines;
  }

  if (lang === 'hi') {
    lines.push(
      `Target ${str(target)}. Abhi ${str(score)}` +
        (Number.isFinite(needNum) ? `, ${str(need)} runs chahiye` : '') +
        (oversLeft != null ? ` — ${str(ballsLeft)} balls (${oversLeft} overs) bachi` : '') +
        (Number.isFinite(rrNum) ? `, RR ${str(rr)}` : '') +
        `.`,
    );
  } else {
    lines.push(
      `Target ${str(target)}. Now ${str(score)}` +
        (Number.isFinite(needNum) ? `, need ${str(need)} more` : '') +
        (oversLeft != null ? ` from ${str(ballsLeft)} balls (${oversLeft} overs)` : '') +
        (Number.isFinite(rrNum) ? ` at RR ${str(rr)}` : '') +
        `.`,
    );
  }
  return lines;
}

/** Bullet rows for live Ask replies (point-by-point, not one flattened paragraph). */
function bulletAnswer(points: Array<{ label: string; text: string }>): string {
  return points
    .map((p) => ({ label: p.label.trim(), text: p.text.replace(/\s+/g, ' ').trim() }))
    .filter((p) => p.label && p.text)
    .map((p) => `• ${p.label}: ${p.text}`)
    .join('\n');
}

function extractTossWinnerFromText(note: string): string | null {
  if (!note) return null;
  const m =
    /^(.+?)\s+have won the toss/i.exec(note) ||
    /^(.+?)\s+won the toss/i.exec(note) ||
    /toss[:\s]+([^.(]+?)(?:\s+won|\s+opted|\(|$)/i.exec(note);
  if (!m) return null;
  const name = m[1].trim().replace(/\s+/g, ' ');
  return name.length >= 2 ? name : null;
}

function formatUpcomingWhen(date: unknown, time: unknown): string {
  return [str(date), str(time)].filter(Boolean).join(', ');
}

/** Finished fixture summary — "kal SL vs Pak details" / who won. */
function describeRecentMatches(data: Record<string, unknown>, lang: Lang): string[] {
  const hi = lang === 'hi';
  const top = (data.top as Record<string, unknown> | null | undefined) ?? null;
  const matches = (data.matches as Array<Record<string, unknown>> | undefined) ?? [];
  if (!top && matches.length === 0) {
    const a = str(data.team1);
    const b = str(data.team2);
    return [
      hi
        ? a && b
          ? `${a} बनाम ${b} का हालिया मैच फीड में नहीं मिला।`
          : 'हालिया मैच फीड में नहीं मिला।'
        : str(data.note) ||
          (a && b ? `No recent ${a} vs ${b} match found in the feed.` : 'No recent matches found in the feed.'),
    ];
  }
  const m = top ?? matches[0]!;
  const vs = Array.isArray(m.teams) ? (m.teams as string[]).join(' vs ') : str(m.teams);
  const when = formatUpcomingWhen(m.date, m.time);
  const scoreBits = [
    m.scoreA ? `${Array.isArray(m.teams) ? str((m.teams as string[])[0]) : 'A'} ${str(m.scoreA)}${m.oversA ? ` (${str(m.oversA)})` : ''}` : null,
    m.scoreB ? `${Array.isArray(m.teams) ? str((m.teams as string[])[1]) : 'B'} ${str(m.scoreB)}${m.oversB ? ` (${str(m.oversB)})` : ''}` : null,
  ].filter(Boolean);
  const lines: string[] = [];
  if (data.usedATeamFallback) {
    lines.push(
      hi
        ? 'सीनियर इंटरनेशनल मैच नहीं मिला — फीड में A/Rising Stars मैच मिला:'
        : 'No senior international fixture found — showing A-team / Rising Stars match from the feed:',
    );
  }
  if (hi) {
    lines.push(
      `${vs}${m.matchType ? ` (${str(m.matchType)})` : ''} — ${str(m.statusDetail) || 'Completed'}` +
        (when ? `, ${when}` : '') +
        (m.series ? `. ${str(m.series)}` : '') +
        '.',
    );
    if (scoreBits.length) lines.push(`स्कोर: ${scoreBits.join(', ')}.`);
    if (m.result) lines.push(`नतीजा: ${str(m.result)}.`);
    else lines.push('नतीजा फीड में साफ नहीं मिला — स्कोर ऊपर देखें।');
  } else {
    lines.push(
      `${vs}${m.matchType ? ` (${str(m.matchType)})` : ''} — ${str(m.statusDetail) || 'Completed'}` +
        (when ? `, ${when}` : '') +
        (m.series ? `. ${str(m.series)}` : '') +
        '.',
    );
    if (scoreBits.length) lines.push(`Score: ${scoreBits.join(', ')}.`);
    if (m.result) lines.push(`Result: ${str(m.result)}.`);
    else lines.push('Result text missing in the feed — see scores above.');
  }
  return lines;
}

/** Full upcoming board — list fixtures (grouped by series), not only the next one. */
function describeUpcomingMatches(data: Record<string, unknown>, lang: Lang): string[] {
  const hi = lang === 'hi';
  const gender = str(data.gender);
  const matches = ((data.matches as Array<Record<string, unknown>> | undefined) ?? []).filter((m) => {
    const tier = str(m.tier);
    if (gender === 'male') return tier === 'senior_men';
    if (gender === 'female') return tier === 'women';
    return tier === 'senior_men' || tier === 'women';
  });
  const team = str(data.team) || (hi ? 'भारत' : 'India');
  const format = str(data.format);
  const sideHi = gender === 'male' ? 'पुरुष ' : gender === 'female' ? 'महिला ' : '';
  const sideEn = gender === 'male' ? "men's " : gender === 'female' ? "women's " : '';
  if (matches.length === 0) {
    return [
      hi
        ? `${team} का कोई upcoming ${sideHi}${format ? `${format} ` : ''}सीनियर इंटरनेशनल मैच फीड में नहीं मिला (U19/A टीम नहीं दिखाते)।`
        : str(data.note) ||
          `No upcoming ${sideEn}senior international${format ? ` ${format}` : ''} matches found for ${team} (U19/A-team fixtures are hidden).`,
    ];
  }

  const oppName = (m: Record<string, unknown>) =>
    str(m.opponent) || (Array.isArray(m.teams) ? str((m.teams as string[])[1]) : 'TBD');

  const groups = new Map<string, Record<string, unknown>[]>();
  for (const m of matches) {
    const key = str(m.series) || `${team} vs ${oppName(m)}`;
    const list = groups.get(key) ?? [];
    list.push(m);
    groups.set(key, list);
  }

  const lines: string[] = [];
  if (hi) {
    lines.push(`${team} ${sideHi ? `(${sideHi.trim()}) ` : ''}के upcoming सीनियर इंटरनेशनल मैच:`);
  } else {
    lines.push(`${team} ${sideEn}upcoming senior internationals:`);
  }

  for (const [series, rows] of groups) {
    const opp = oppName(rows[0]!);
    if (hi) {
      lines.push(`\n${team} बनाम ${opp}${series ? ` — ${series}` : ''}`);
    } else {
      lines.push(`\n${team} vs ${opp}${series ? ` — ${series}` : ''}`);
    }
    for (const m of rows) {
      const when = formatUpcomingWhen(m.date, m.time);
      const venue = str(m.venue);
      const label = hi ? str(m.labelHi) || str(m.matchType) : str(m.labelEn) || str(m.matchType);
      const fmt = str(m.matchType);
      if (hi) {
        lines.push(
          `• ${when || 'तारीख जल्द'}${label ? `: ${label}` : ''}` +
            (venue ? ` — ${venue}` : '') +
            (fmt && !label.includes(fmt) ? ` (${fmt})` : ''),
        );
      } else {
        lines.push(
          `• ${when || 'TBD'}${label ? `: ${label}` : ''}` +
            (venue ? ` — ${venue}` : '') +
            (fmt && !label.includes(fmt) ? ` (${fmt})` : ''),
        );
      }
    }
  }

  return lines;
}

function describeNextWicketOutlook(m: Record<string, unknown>, lang: Lang): string[] {
  const current = m.current as Record<string, unknown> | null;
  const batsmen = (m.batsmen as Array<Record<string, unknown>> | undefined) ?? [];
  const bowler = m.bowler as Record<string, unknown> | null | undefined;
  const team = str(current?.battingTeam);
  const scoreLine = `${str(current?.score)}/${str(current?.wickets)} (${str(current?.overs)})`;
  const names = batsmen
    .slice(0, 2)
    .map((b) => {
      const nm = str(b.name);
      return nm ? `${nm} ${str(b.runs)}(${str(b.balls)})` : '';
    })
    .filter(Boolean);
  const crease = names.length ? names.join(lang === 'hi' ? ' aur ' : ' and ') : null;
  const hi = lang === 'hi';
  const status = crease
    ? hi
      ? `${team || 'Batting side'} ki batting filhaal achhi aur steady chal rahi hai.`
      : `${team || 'Batting side'} are batting steadily right now.`
    : hi
      ? `${team || 'Team'} ka live situation soft hai — exact next wicket time predict nahi kar sakte.`
      : `${team || 'Team'} situation is soft — exact next-wicket timing cannot be predicted.`;
  const scoreCrease = crease
    ? hi
      ? `${str(current?.overs)} overs ke baad score ${scoreLine} hai, aur crease par ${crease} maujood hain.`
      : `After ${str(current?.overs)} overs the score is ${scoreLine}, with ${crease} at the crease.`
    : hi
      ? `Abhi score ${team} ${scoreLine}.`
      : `Current score ${team} ${scoreLine}.`;
  const bowling = bowler?.name
    ? hi
      ? `${str(bowler.name)} abhi pressure bana sakte hain aur match mein wapsi laa sakte hain.`
      : `${str(bowler.name)} can still create pressure and pull the match back.`
    : hi
      ? 'Bowlers abhi bhi pressure banakar match mein wapsi kar sakte hain.'
      : 'Bowlers can still create pressure and fight back.';
  const chance = hi
    ? 'Aggressive shots khelne par wicket girne ka risk badh jata hai, halanki cricket mein iski koi guarantee nahi hoti.'
    : 'An aggressive shot raises the wicket risk, though there is never a guarantee in cricket.';
  return [
    bulletAnswer([
      { label: 'Current Status', text: status },
      { label: 'Score & Crease', text: scoreCrease },
      { label: 'Bowling Pressure', text: bowling },
      { label: 'Wicket Chance', text: chance },
    ]),
  ];
}

function describeMatch(m: Record<string, unknown>, lang: Lang, focus: 'summary' | 'rate' | 'batters' = 'summary'): string {
  const teams = (m.teams as unknown[] | undefined)?.map(str).filter(Boolean) ?? [];
  const vs = teams.join(lang === 'hi' ? ' vs ' : ' vs ');
  const innings = (m.innings as Array<Record<string, unknown>> | undefined) ?? [];
  const scores = innings.map((i) => `${str(i.team)} ${str(i.score)} (${str(i.overs)})`).join(', ');
  const current = m.current as Record<string, unknown> | null;
  const batsmen = (m.batsmen as Array<Record<string, unknown>> | undefined) ?? [];
  const chaseActive = m.chaseActive === true || (current?.runsRequired != null && current?.requiredRunRate != null);
  const hi = lang === 'hi';
  const creaseBits = batsmen.slice(0, 2).map((b) => {
    if (!b?.name) return '';
    return hi
      ? `${str(b.name)} ${str(b.runs)} (${str(b.balls)} balls, ${str(b.fours)} fours, ${str(b.sixes)} sixes)`
      : `${str(b.name)} ${str(b.runs)} (${str(b.balls)} balls, ${str(b.fours)} fours, ${str(b.sixes)} sixes)`;
  }).filter(Boolean);

  if (focus === 'rate') {
    if (chaseActive && current?.runsRequired != null && current?.requiredRunRate != null) {
      const rr = current.runRate != null ? str(current.runRate) : null;
      return bulletAnswer([
        {
          label: 'Chase Status',
          text: hi
            ? `${str(current.battingTeam)} ko ${str(current.ballsRemaining)} balls me ${str(current.runsRequired)} runs chahiye.`
            : `${str(current.battingTeam)} need ${str(current.runsRequired)} runs from ${str(current.ballsRemaining)} balls.`,
        },
        {
          label: 'Required Rate',
          text: hi
            ? `RRR ${str(current.requiredRunRate)} per over` + (rr ? `, abhi RR ${rr}` : '') + `.`
            : `Required rate ${str(current.requiredRunRate)} per over` + (rr ? `, current RR ${rr}` : '') + `.`,
        },
        {
          label: 'Score & Crease',
          text:
            `${str(current.score)}/${str(current.wickets)} (${str(current.overs)} ov)` +
            (creaseBits.length ? (hi ? `, crease par ${creaseBits.join(' aur ')}` : `, at the crease ${creaseBits.join(' and ')}`) : '') +
            `.`,
        },
      ]);
    }
    const rr = current?.runRate != null ? str(current.runRate) : null;
    return bulletAnswer([
      {
        label: 'Current Status',
        text: hi
          ? 'Abhi pehli innings chal rahi hai — chase target / RRR abhi nahi hai.'
          : 'Still first innings — no chase target or RRR yet.',
      },
      {
        label: 'Score & Rate',
        text:
          `${str(current?.battingTeam)} ${str(current?.score)}/${str(current?.wickets)} (${str(current?.overs)} ov)` +
          (rr ? `, RR ${rr}` : '') +
          `.`,
      },
    ]);
  }

  if (focus === 'batters') {
    if (creaseBits.length === 0) {
      return bulletAnswer([
        {
          label: 'Current Status',
          text: hi
            ? 'Abhi crease par batters ka detail available nahi hai.'
            : 'Current batter details are not available right now.',
        },
        ...(scores
          ? [{ label: 'Score', text: hi ? `Match score ${scores}.` : `Match score ${scores}.` }]
          : []),
      ]);
    }
    return bulletAnswer([
      {
        label: 'Current Status',
        text: hi
          ? 'Crease par batters steady / active phase me hain.'
          : 'The batters at the crease are in an active phase.',
      },
      {
        label: 'Score & Crease',
        text:
          (scores ? `${scores}. ` : '') +
          (hi ? `Crease par ${creaseBits.join(' aur ')}.` : `At the crease: ${creaseBits.join(' and ')}.`),
      },
      ...(batsmen[0]
        ? [
            {
              label: 'Strike Focus',
              text: hi
                ? `${str(batsmen[0].name)} abhi ${str(batsmen[0].runs)}(${str(batsmen[0].balls)}) pe hain — timing aur shot selection matter karegi.`
                : `${str(batsmen[0].name)} is on ${str(batsmen[0].runs)}(${str(batsmen[0].balls)}) — timing and shot selection matter from here.`,
            },
          ]
        : []),
    ]);
  }

  const points: Array<{ label: string; text: string }> = [
    {
      label: 'Match',
      text: `${vs}${m.statusDetail ? ` — ${str(m.statusDetail)}` : ''}.`,
    },
  ];
  if (scores) {
    points.push({
      label: 'Score',
      text: scores + (current?.runRate != null && !chaseActive ? `, RR ${str(current.runRate)}` : '') + '.',
    });
  }
  if (chaseActive && current?.runsRequired != null && current.ballsRemaining) {
    points.push({
      label: 'Chase',
      text: hi
        ? `${str(current.battingTeam)} ko ${str(current.ballsRemaining)} balls me ${str(current.runsRequired)} chahiye (RRR ${str(current.requiredRunRate)}` +
          (current.runRate != null ? `, RR ${str(current.runRate)}` : '') +
          `).`
        : `${str(current.battingTeam)} need ${str(current.runsRequired)} from ${str(current.ballsRemaining)} balls (RRR ${str(current.requiredRunRate)}` +
          (current.runRate != null ? `, RR ${str(current.runRate)}` : '') +
          `).`,
    });
  } else if (m.note) {
    points.push({ label: 'Note', text: `${str(m.note)}.` });
  }
  if (creaseBits.length) {
    points.push({
      label: 'Score & Crease',
      text: hi ? `Crease par ${creaseBits.join(' aur ')}.` : `At the crease: ${creaseBits.join(' and ')}.`,
    });
  }
  if (m.stale) {
    points.push({
      label: 'Data',
      text: hi ? 'Data me delay ho sakta hai.' : 'Data may be delayed.',
    });
  }
  return bulletAnswer(points);
}

const HISTORY_TOOLS = new Set([
  'get_player_history',
  'get_event_results',
  'get_event_titles',
  'get_event_leaders',
  'get_format_leaders',
  'get_event_standings',
  'get_event_team_matches',
  'get_event_extremes',
  'get_event_awards',
  'get_event_phase_stats',
  'get_head_to_head',
  'get_venue_history',
  'get_team_phase_stats',
]);
function describeHistory(name: string, data: Record<string, unknown>, lang: Lang, question: string): string[] {
  const hi = lang === 'hi';
  const candidates = data.candidates as Array<Record<string, unknown>> | undefined;
  if (candidates?.length) {
    const list = candidates.map((c) => str(c.name)).join(', ');
    return [hi ? `कई खिलाड़ी मिले: ${list}। आप किसके बारे में पूछ रहे हैं?` : `Several players match: ${list}. Which one do you mean?`];
  }
  if (data.found === false) return [hi ? 'यह संग्रह में नहीं मिला।' : `Not found in the archive. ${str(data.note)}`.trim()];
  const lines: string[] = [];
  if (name === 'get_player_history') {
    const battingByEvent =
      (data.battingByEvent as Array<Record<string, unknown>> | undefined) ??
      (data.byEvent as Array<Record<string, unknown>> | undefined) ??
      [];
    const bowlingByEvent = (data.bowlingByEvent as Array<Record<string, unknown>> | undefined) ?? [];
    if (data.event) {
      const bowlingFocus = wantsBowlingStats(question) && !wantsHundredStats(question);
      if (bowlingFocus) {
        if (bowlingByEvent.length === 0) {
          lines.push(
            hi
              ? `${str(data.player)} के लिए "${str(data.event)}" में गेंदबाजी आंकड़े संग्रह में नहीं मिले।`
              : `${str(data.player)}: no bowling figures in archive matches whose event contains "${str(data.event)}".`,
          );
        } else {
          const wickets = Number(data.wicketsInEvent ?? bowlingByEvent.reduce((s, r) => s + Number(r.wickets ?? 0), 0));
          lines.push(
            hi
              ? `${str(data.player)} के "${str(data.event)}" में ${wickets} विकेट हैं।`
              : `${str(data.player)} has ${wickets} wicket(s) in ${str(data.event)}.`,
          );
          for (const row of bowlingByEvent.slice(0, 4)) {
            lines.push(
              hi
                ? `- ${str(row.event)} (${str(row.matchType)}): ${str(row.wickets)} विकेट, ${str(row.overs)} ओवर, इकॉनमी ${str(row.economy ?? '-')}, औसत ${str(row.average ?? '-')}.`
                : `- ${str(row.event)} (${str(row.matchType)}): ${str(row.wickets)} wickets, ${str(row.overs)} overs, economy ${str(row.economy ?? '-')}, average ${str(row.average ?? '-')}.`,
            );
          }
        }
      } else if (battingByEvent.length === 0) {
        lines.push(hi ? `${str(data.player)} के लिए "${str(data.event)}" से मेल खाते मैच संग्रह में नहीं मिले।` : `${str(data.player)}: no archive matches whose event contains "${str(data.event)}".`);
      } else {
        const hundreds = Number(data.hundredsInEvent ?? battingByEvent.reduce((s, r) => s + Number(r.hundreds ?? 0), 0));
        const runs = Number(data.runsInEvent ?? battingByEvent.reduce((s, r) => s + Number(r.runs ?? 0), 0));
        const yearBit = data.year ? ` ${str(data.year)}` : '';
        const eventLabel = `${str(data.event)}${yearBit}`;
        if (wantsHundredStats(question)) {
          lines.push(
            hi
              ? `${str(data.player)} ने "${eventLabel}" में ${hundreds} शतक लगाए हैं।`
              : `${str(data.player)} has ${hundreds} hundred(s) in ${eventLabel}.`,
          );
        } else {
          lines.push(
            hi
              ? `${str(data.player)} — ${eventLabel}: ${runs} रन, ${hundreds} शतक.`
              : `${str(data.player)} — ${eventLabel}: ${runs} runs, ${hundreds} hundreds.`,
          );
        }
        for (const row of battingByEvent.slice(0, 4)) {
          lines.push(
            hi
              ? `- ${str(row.event)} (${str(row.matchType)}): ${str(row.runs)} रन, ${str(row.hundreds)} शतक, सर्वोच्च ${str(row.highest)} (${str(row.innings)} पारी).`
              : `- ${str(row.event)} (${str(row.matchType)}): ${str(row.runs)} runs, ${str(row.hundreds)} hundreds, highest ${str(row.highest)} (${str(row.innings)} innings).`,
          );
        }
      }
    } else {
      const batting = (data.batting as Array<Record<string, unknown>> | undefined) ?? [];
      const bowling = (data.bowling as Array<Record<string, unknown>> | undefined) ?? [];
      const intlTypes = new Set(['ODI', 'IT20', 'Test']);
      const intlBat = batting.filter(
        (b) => b.teamType === 'international' && intlTypes.has(String(b.matchType ?? '')),
      );
      const intlBowl = bowling.filter(
        (b) => b.teamType === 'international' && intlTypes.has(String(b.matchType ?? '')),
      );
      const wantsIntlCareer = /internationals?|इंटरनेशनल/i.test(question);
      const batRows = wantsIntlCareer || intlBat.length > 0 ? (intlBat.length ? intlBat : batting) : batting;
      const bowlRows = wantsIntlCareer || intlBowl.length > 0 ? (intlBowl.length ? intlBowl : bowling) : bowling;

      if (wantsBowlingStats(question) && !wantsHundredStats(question)) {
        const wickets = bowlRows.reduce((s, r) => s + (Number(r.wickets) || 0), 0);
        if (wickets > 0) {
          lines.push(
            hi
              ? `${str(data.player)} अंतरराष्ट्रीय गेंदबाजी: ${wickets} विकेट.`
              : `${str(data.player)} international bowling: ${wickets} wickets.`,
          );
          for (const bowl of bowlRows.slice(0, 4)) {
            if (!(Number(bowl.wickets) > 0)) continue;
            lines.push(
              hi
                ? `- ${str(bowl.matchType)}: ${str(bowl.wickets)} विकेट, इकॉनमी ${str(bowl.economy)}, सर्वश्रेष्ठ ${str(bowl.best)}.`
                : `- ${str(bowl.matchType)}: ${str(bowl.wickets)} wickets, economy ${str(bowl.economy)}, best ${str(bowl.best)}.`,
            );
          }
        } else {
          lines.push(hi ? `${str(data.player)} के गेंदबाजी आंकड़े संग्रह में नहीं मिले।` : `No bowling figures found in the archive for ${str(data.player)}.`);
        }
      } else {
        const runs = batRows.reduce((s, r) => s + (Number(r.runs) || 0), 0);
        const hundreds = batRows.reduce((s, r) => s + (Number(r.hundreds) || 0), 0);
        const innings = batRows.reduce((s, r) => s + (Number(r.innings) || 0), 0);
        if (batRows.length > 0) {
          if (wantsHundredStats(question)) {
            lines.push(
              hi
                ? `${str(data.player)} के अंतरराष्ट्रीय करियर में ${hundreds} शतक हैं (${runs} रन).`
                : `${str(data.player)} has ${hundreds} international hundred(s) (${runs} runs).`,
            );
          } else {
            lines.push(
              hi
                ? `${str(data.player)} — अंतरराष्ट्रीय: ${runs} रन, ${hundreds} शतक (${innings} पारी).`
                : `${str(data.player)} — international: ${runs} runs, ${hundreds} hundreds (${innings} innings).`,
            );
          }
          for (const bat of batRows.slice(0, 4)) {
            lines.push(
              hi
                ? `- ${str(bat.matchType)}: ${str(bat.runs)} रन, ${str(bat.hundreds)} शतक, सर्वोच्च ${str(bat.highest)} (${str(bat.innings)} पारी).`
                : `- ${str(bat.matchType)}: ${str(bat.runs)} runs, ${str(bat.hundreds)} hundreds, highest ${str(bat.highest)} (${str(bat.innings)} innings).`,
            );
          }
        }
        const wickets = bowlRows.reduce((s, r) => s + (Number(r.wickets) || 0), 0);
        if (wickets > 0 && !wantsHundredStats(question)) {
          lines.push(
            hi
              ? `गेंदबाजी (अंतरराष्ट्रीय): ${wickets} विकेट.`
              : `Bowling (international): ${wickets} wickets.`,
          );
        }
      }
    }
  } else if (name === 'get_head_to_head') {
    const [a, b] = ((data.teams as unknown[]) ?? []).map(str);
    const rows = (data.results as Array<Record<string, unknown>> | undefined) ?? [];
    const recent = (data.recentMatches as Array<Record<string, unknown>> | undefined) ?? [];
    const recentCount = typeof data.recentCount === 'number' ? data.recentCount : recent.length;
    const recentAsked = typeof data.recentAsked === 'number' ? data.recentAsked : 5;
    const recentWins = (data.recentWins as Record<string, number> | undefined) ?? {};
    const winsA = Number(recentWins[a] ?? 0);
    const winsB = Number(recentWins[b] ?? 0);

    if (rows.length === 0 && recent.length === 0) {
      lines.push(
        hi
          ? `${a} और ${b} का संग्रह में कोई मुकाबला नहीं मिला।`
          : `No ${a} v ${b} matches in the archive.`,
      );
    } else {
      const top = rows[0];
      if (top) {
        lines.push(
          hi
            ? `• कुल रिकॉर्ड (${str(top.matchType)}): ${str(top.matches)} मैच — ${a} ${str(top[`${a} wins`])} जीत, ${b} ${str(top[`${b} wins`])} जीत`
            : `• Overall (${str(top.matchType)}): ${str(top.matches)} matches — ${a} ${str(top[`${a} wins`])} wins, ${b} ${str(top[`${b} wins`])} wins`,
        );
      }

      if (recentCount > 0) {
        if (recentCount < recentAsked) {
          lines.push(
            hi
              ? `• पिछले ${recentAsked}: संग्रह में सिर्फ ${recentCount} ${recentCount === 1 ? 'मुकाबला' : 'मुकाबले'} मिले (पूरे ${recentAsked} नहीं खेले)`
              : `• Last ${recentAsked}: only ${recentCount} meeting${recentCount === 1 ? '' : 's'} in the archive (they have not played a full last-${recentAsked} set)`,
          );
        } else {
          lines.push(hi ? `• पिछले ${recentAsked} मुकाबले:` : `• Last ${recentAsked} meetings:`);
        }

        for (const m of recent.slice(0, recentAsked)) {
          const margin =
            m.winByRuns != null
              ? hi
                ? `${str(m.winByRuns)} रन से`
                : `by ${str(m.winByRuns)} runs`
              : m.winByWickets != null
                ? hi
                  ? `${str(m.winByWickets)} विकेट से`
                  : `by ${str(m.winByWickets)} wickets`
                : '';
          const winner = str(m.winner) || (hi ? 'कोई नतीजा नहीं' : 'no result');
          lines.push(`• ${str(m.date) || '—'}: ${winner}${margin ? ` (${margin})` : ''}`);
        }

        const edge =
          winsA === winsB
            ? hi
              ? `• इनमें बराबरी: दोनों ${winsA} जीत`
              : `• Among these: even — both ${winsA} wins`
            : winsA > winsB
              ? hi
                ? `• इनमें आगे: ${a} (${winsA}–${winsB})`
                : `• Among these: ${a} lead ${winsA}–${winsB}`
              : hi
                ? `• इनमें आगे: ${b} (${winsB}–${winsA})`
                : `• Among these: ${b} lead ${winsB}–${winsA}`;
        lines.push(edge);
      }
    }
  } else if (name === 'get_venue_history') {
    for (const r of ((data.formats as Array<Record<string, unknown>> | undefined) ?? []).slice(0, 2)) {
      lines.push(
        hi
          ? `${str(data.venue)} (${str(r.matchType)}): ${str(r.matches)} मैच, पहली पारी का औसत स्कोर ${str(r.averageFirstInningsScore ?? '-')}; पहले बल्लेबाजी करके ${str(r.batFirstWins)} और लक्ष्य का पीछा करके ${str(r.chasingWins)} जीत.`
          : `${str(data.venue)} (${str(r.matchType)}): ${str(r.matches)} matches, average first-innings score ${str(r.averageFirstInningsScore ?? '-')}; batting first won ${str(r.batFirstWins)}, chasing won ${str(r.chasingWins)}.`,
      );
    }
  } else if (name === 'get_team_phase_stats') {
    for (const r of ((data.phases as Array<Record<string, unknown>> | undefined) ?? []).slice(0, 3)) {
      lines.push(
        hi
          ? `${str(data.team)} ${str(r.phase)}: रन रेट ${str(r.runRate)}, प्रति पारी ${str(r.wicketsPerInnings)} विकेट.`
          : `${str(data.team)} ${str(r.phase)}: run rate ${str(r.runRate)}, ${str(r.wicketsPerInnings)} wickets per innings.`,
      );
    }
  } else if (name === 'get_event_leaders') {
    const top = data.top as Record<string, unknown> | undefined;
    if (!top) {
      lines.push(
        hi
          ? `"${str(data.event)}"${data.year ? ` ${str(data.year)}` : ''} के लिए लीडरबोर्ड नहीं मिला (सीजन संग्रह में अधूरा हो सकता है)।`
          : `No leaders found for "${str(data.event)}"${data.year ? ` ${str(data.year)}` : ''} (season may not be finished in the archive).`,
      );
    } else if (data.kind === 'bowling') {
      lines.push(
        hi
          ? `${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} में सबसे अधिक विकेट: ${str(top.player)} — ${str(top.wickets)} विकेट (${str(top.matches)} मैच).`
          : `Most wickets in ${str(data.event)}${data.year ? ` ${str(data.year)}` : ''}: ${str(top.player)} — ${str(top.wickets)} wickets (${str(top.matches)} matches).`,
      );
    } else if (data.kind === 'runs_conceded') {
      lines.push(
        hi
          ? `${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} में सबसे अधिक रन दिए: ${str(top.player)} — ${str(top.runsConceded)} रन.`
          : `Most runs conceded in ${str(data.event)}${data.year ? ` ${str(data.year)}` : ''}: ${str(top.player)} — ${str(top.runsConceded)} runs.`,
      );
    } else if (data.kind === 'sixes') {
      lines.push(
        hi
          ? `${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} में सबसे अधिक छक्के: ${str(top.player)} — ${str(top.sixes)}.`
          : `Most sixes in ${str(data.event)}${data.year ? ` ${str(data.year)}` : ''}: ${str(top.player)} — ${str(top.sixes)}.`,
      );
    } else if (data.kind === 'hundreds') {
      lines.push(
        hi
          ? `${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} में सबसे अधिक शतक: ${str(top.player)} — ${str(top.hundreds)} शतक (${str(top.runs)} रन).`
          : `Most hundreds in ${str(data.event)}${data.year ? ` ${str(data.year)}` : ''}: ${str(top.player)} — ${str(top.hundreds)} hundreds (${str(top.runs)} runs).`,
      );
    } else {
      lines.push(
        hi
          ? `${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} में सबसे अधिक रन: ${str(top.player)} — ${str(top.runs)} रन (${str(top.matches)} मैच, सर्वोच्च ${str(top.highest)}).`
          : `Most runs in ${str(data.event)}${data.year ? ` ${str(data.year)}` : ''}: ${str(top.player)} — ${str(top.runs)} runs (${str(top.matches)} matches, highest ${str(top.highest)}).`,
      );
    }
    for (const row of ((data.leaders as Array<Record<string, unknown>> | undefined) ?? []).slice(0, 5)) {
      if (data.kind === 'bowling') lines.push(`- ${str(row.rank)}. ${str(row.player)}: ${str(row.wickets)} wickets`);
      else if (data.kind === 'runs_conceded') lines.push(`- ${str(row.rank)}. ${str(row.player)}: ${str(row.runsConceded)} conceded`);
      else if (data.kind === 'sixes') lines.push(`- ${str(row.rank)}. ${str(row.player)}: ${str(row.sixes)} sixes`);
      else if (data.kind === 'fours') lines.push(`- ${str(row.rank)}. ${str(row.player)}: ${str(row.fours)} fours`);
      else if (data.kind === 'hundreds') lines.push(`- ${str(row.rank)}. ${str(row.player)}: ${str(row.hundreds)} hundreds`);
      else lines.push(`- ${str(row.rank)}. ${str(row.player)}: ${str(row.runs)} runs`);
    }
  } else if (name === 'get_format_leaders') {
    const top = data.top as Record<string, unknown> | undefined;
    const fmt = str(data.format) || 'T20';
    if (!top) {
      lines.push(
        hi
          ? `${fmt} के टॉप प्लेयर संग्रह में नहीं मिले।`
          : `No top ${fmt} players found in the archive.`,
      );
    } else if (data.kind === 'bowling') {
      lines.push(
        hi
          ? `${fmt} (अंतरराष्ट्रीय) में सबसे अधिक विकेट: ${str(top.player)} — ${str(top.wickets)}.`
          : `Most wickets in international ${fmt}: ${str(top.player)} — ${str(top.wickets)}.`,
      );
    } else {
      lines.push(
        hi
          ? `${fmt} (अंतरराष्ट्रीय) में सबसे अधिक रन: ${str(top.player)} — ${str(top.runs)} रन.`
          : `Most runs in international ${fmt}: ${str(top.player)} — ${str(top.runs)} runs.`,
      );
    }
    for (const row of ((data.leaders as Array<Record<string, unknown>> | undefined) ?? []).slice(0, 5)) {
      if (data.kind === 'bowling') lines.push(`- ${str(row.rank)}. ${str(row.player)}: ${str(row.wickets)} wickets`);
      else lines.push(`- ${str(row.rank)}. ${str(row.player)}: ${str(row.runs)} runs`);
    }
  } else if (name === 'get_icc_rankings') {
    const players = (data.players as Array<Record<string, unknown>> | undefined) ?? [];
    const fmt = str(data.format) || 'T20';
    const kind = str(data.kind) || 'batting';
    const genderLabel =
      data.gender === 'female' ? (hi ? 'महिला ' : "women's ") : '';
    if (players.length === 0) {
      lines.push(
        hi
          ? `${genderLabel}${fmt} ICC रैंकिंग अभी उपलब्ध नहीं है।`
          : `No ${genderLabel}${fmt} ICC rankings available right now.`,
      );
    } else {
      const kindHi = kind === 'bowling' ? 'गेंदबाजी' : kind === 'allrounder' ? 'ऑलराउंडर' : 'बल्लेबाजी';
      const kindEn = kind === 'bowling' ? 'bowling' : kind === 'allrounder' ? 'all-rounder' : 'batting';
      lines.push(
        hi
          ? `${genderLabel}${fmt} ICC ${kindHi} रैंकिंग (टॉप ${players.length}):`
          : `ICC ${genderLabel}${fmt} ${kindEn} rankings (top ${players.length}):`,
      );
      for (const row of players.slice(0, 5)) {
        const team = str(row.team);
        const rating = row.rating != null && row.rating !== '' ? ` — ${str(row.rating)}` : '';
        lines.push(
          `- ${str(row.rank)}. ${str(row.player)}${team ? ` (${team})` : ''}${rating}`,
        );
      }
    }
  } else if (name === 'get_event_team_matches') {
    const matches = (data.matches as Array<Record<string, unknown>> | undefined) ?? [];
    if (matches.length === 0) {
      lines.push(
        hi
          ? `${str(data.team1)} बनाम ${str(data.team2)} के लिए ${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} में मैच नहीं मिले।`
          : `No archive matches for ${str(data.team1)} vs ${str(data.team2)} in ${str(data.event)}${data.year ? ` ${str(data.year)}` : ''}.`,
      );
    } else {
      lines.push(
        hi
          ? `${str(data.team1)} बनाम ${str(data.team2)} (${str(data.event)}${data.year ? ` ${str(data.year)}` : ''}):`
          : `${str(data.team1)} vs ${str(data.team2)} (${str(data.event)}${data.year ? ` ${str(data.year)}` : ''}):`,
      );
      for (const m of matches.slice(0, 5)) {
        const inns = ((m.innings as Array<Record<string, unknown>> | undefined) ?? [])
          .map((i) => `${str(i.team)} ${str(i.score)}`)
          .join(', ');
        const margin =
          m.winByRuns != null ? `by ${str(m.winByRuns)} runs` : m.winByWickets != null ? `by ${str(m.winByWickets)} wickets` : '';
        lines.push(`- ${str(m.date)}: ${inns || (m.teams as string[] | undefined)?.join(' vs ')}; winner ${str(m.winner)}${margin ? ` ${margin}` : ''}.`);
      }
    }
  } else if (name === 'get_event_extremes') {
    const high = (data.highestTotals as Array<Record<string, unknown>> | undefined) ?? [];
    if (high.length === 0) {
      lines.push(
        hi
          ? `"${str(data.event)}"${data.year ? ` ${str(data.year)}` : ''} के लिए एक्सट्रीम नहीं मिले।`
          : `No extremes in the archive for "${str(data.event)}"${data.year ? ` ${str(data.year)}` : ''}.`,
      );
    } else {
      const top = high[0];
      lines.push(
        hi
          ? `${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} में सर्वोच्च टीम स्कोर: ${str(top.team)} ${str(top.score)}.`
          : `Highest team total in ${str(data.event)}${data.year ? ` ${str(data.year)}` : ''}: ${str(top.team)} ${str(top.score)}.`,
      );
      const low = (data.lowestAllOutTotals as Array<Record<string, unknown>> | undefined)?.[0];
      if (low) lines.push(hi ? `सबसे कम ऑल-आउट: ${str(low.team)} ${str(low.score)}.` : `Lowest all-out: ${str(low.team)} ${str(low.score)}.`);
      const win = (data.biggestWins as Array<Record<string, unknown>> | undefined)?.[0];
      if (win) {
        const margin =
          win.winByRuns != null ? `${str(win.winByRuns)} runs` : win.winByWickets != null ? `${str(win.winByWickets)} wickets` : '';
        lines.push(hi ? `बड़ी जीत: ${str(win.winner)} (${margin}).` : `Biggest win: ${str(win.winner)} (${margin}).`);
      }
    }
  } else if (name === 'get_event_standings') {
    const rows = (data.standings as Array<Record<string, unknown>> | undefined) ?? [];
    if (rows.length === 0) {
      lines.push(
        hi
          ? `"${str(data.event)}"${data.year ? ` ${str(data.year)}` : ''} के लिए स्टैंडिंग नहीं मिली।`
          : `No standings in the archive for "${str(data.event)}"${data.year ? ` ${str(data.year)}` : ''}.`,
      );
    } else {
      lines.push(
        hi
          ? `${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} स्टैंडिंग (2 अंक जीत + NRR):`
          : `${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} standings (2 pts/win + NRR):`,
      );
      for (const row of rows.slice(0, 8)) {
        lines.push(
          `- ${str(row.team)}: ${str(row.played)} played, ${str(row.won)} won, ${str(row.points)} pts, NRR ${str(row.nrr ?? '-')}`,
        );
      }
    }
  } else if (name === 'get_event_awards') {
    const top = data.top as Record<string, unknown> | undefined;
    if (!top) {
      lines.push(
        hi
          ? `Player of the Match अवॉर्ड नहीं मिले।`
          : `No Player of the Match awards found in the archive.`,
      );
    } else {
      lines.push(
        hi
          ? `सबसे अधिक Player of the Match: ${str(top.player)} (${str(top.playerOfMatchAwards)}).`
          : `Most Player of the Match awards: ${str(top.player)} (${str(top.playerOfMatchAwards)}).`,
      );
      for (const row of ((data.leaders as Array<Record<string, unknown>> | undefined) ?? []).slice(0, 5)) {
        lines.push(`- ${str(row.rank)}. ${str(row.player)}: ${str(row.playerOfMatchAwards)}`);
      }
    }
  } else if (name === 'get_event_phase_stats') {
    const top = data.top as Record<string, unknown> | undefined;
    if (!top) {
      lines.push(
        hi
          ? `इस फिल्टर के लिए फेज़ आंकड़े नहीं मिले।`
          : `No phase figures for this filter in the archive.`,
      );
    } else if (data.subject === 'batter') {
      lines.push(
        hi
          ? `${str(data.phase)}: ${str(top.player)} — ${str(top.runs)} रन (SR ${str(top.strikeRate)}).`
          : `${str(data.phase)}: ${str(top.player)} — ${str(top.runs)} runs (SR ${str(top.strikeRate)}).`,
      );
    } else {
      lines.push(
        hi
          ? `${str(top.phase ?? data.phase)}: ${str(top.team)} — रन रेट ${str(top.runRate)}.`
          : `${str(top.phase ?? data.phase)}: ${str(top.team)} — run rate ${str(top.runRate)}.`,
      );
    }
  } else if (name === 'get_event_titles') {
    const top = data.top as Record<string, unknown> | undefined;
    const leaders = ((data.leaders as Array<Record<string, unknown>> | undefined) ?? []) as Array<
      Record<string, unknown>
    >;
    const teamAsk =
      /how\s+many\s+times?.{0,12}(?:has|have)\s+([A-Za-z][A-Za-z .]{1,40}?)\s+won/i.exec(question)?.[1]?.trim() ??
      null;
    const teamRow = teamAsk
      ? leaders.find((row) => {
          const team = str(row.team).toLowerCase();
          const ask = teamAsk.toLowerCase();
          return team === ask || team.includes(ask) || ask.includes(team);
        })
      : null;
    if (teamRow) {
      lines.push(
        hi
          ? `${str(teamRow.team)} ने ${str(data.event)} ${str(teamRow.titles)} बार जीता है।`
          : `${str(teamRow.team)} have won ${str(data.event)} ${str(teamRow.titles)} time(s).`,
      );
    } else if (!top) {
      // Prefer curated knowledge over a dead "No Final winners" line for famous asks.
      const knowledge = directKnowledgeAnswer(question, hi ? 'hi' : 'en');
      lines.push(
        knowledge ??
          (hi
            ? `"${str(data.event)}" के लिए फ़ाइनल विजेता नहीं मिले।`
            : `No Final winners found for "${str(data.event)}".`),
      );
    } else {
      lines.push(
        hi
          ? `${str(data.event)} में सबसे अधिक टाइटल: ${str(top.team)} — ${str(top.titles)}.`
          : `Most titles in ${str(data.event)}: ${str(top.team)} — ${str(top.titles)}.`,
      );
      for (const row of leaders.slice(0, 5)) {
        lines.push(`- ${str(row.rank)}. ${str(row.team)}: ${str(row.titles)}`);
      }
    }
  } else if (name === 'get_event_results') {
    if (!data.tournamentWinner && !data.final) {
      const matchCount = Number(data.matchCount ?? 0);
      lines.push(
        hi
          ? matchCount > 0
            ? `"${str(data.event)}"${data.year ? ` ${str(data.year)}` : ''} के ${matchCount} मैच मिले, लेकिन विजेता तय नहीं हो सका।`
            : `"${str(data.event)}"${data.year ? ` ${str(data.year)}` : ''} का विजेता अभी उपलब्ध नहीं है।`
          : matchCount > 0
            ? `Found ${matchCount} match(es) for "${str(data.event)}"${data.year ? ` ${str(data.year)}` : ''} but could not confirm the winner.`
            : `Winner for "${str(data.event)}"${data.year ? ` ${str(data.year)}` : ''} is not available yet.`,
      );
    } else {
      const final = data.final as Record<string, unknown> | undefined;
      const winner = str(data.tournamentWinner);
      lines.push(
        hi
          ? `${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} का विजेता: ${winner || 'अज्ञात'}.`
          : `${str(data.event)}${data.year ? ` ${str(data.year)}` : ''} winner: ${winner || 'unknown'}.`,
      );
      if (final) {
        const margin =
          final.winByRuns != null
            ? hi
              ? `${str(final.winByRuns)} रनों से`
              : `by ${str(final.winByRuns)} runs`
            : final.winByWickets != null
              ? hi
                ? `${str(final.winByWickets)} विकेट से`
                : `by ${str(final.winByWickets)} wickets`
              : final.eliminator
                ? hi
                  ? `एलिमिनेटर: ${str(final.eliminator)}`
                  : `eliminator ${str(final.eliminator)}`
                : '';
        lines.push(
          hi
            ? `${str(final.matchNumber) || 'हाइलाइट'}: ${(final.teams as string[] | undefined)?.join(' बनाम ') ?? ''} (${str(final.date)})${margin ? `, ${margin}` : ''}.`
            : `${str(final.matchNumber) || 'Highlight'}: ${(final.teams as string[] | undefined)?.join(' vs ') ?? ''} (${str(final.date)})${margin ? `, ${margin}` : ''}.`,
        );
      }
    }
  }
  return lines;
}

/**
 * Normalize Ask text for the chat bubble.
 * Keeps point-by-point `• Label: …` rows (one bullet per line); flattens other raggy newlines.
 */
export function formatPlainParagraph(text: string): string {
  const cleaned = text
    .replace(/\r\n/g, '\n')
    .replace(/\n?\(Demo answer built from app data without an AI model\.\)\s*$/i, '')
    .replace(/\n?\(डेमो उत्तर: बिना AI मॉडल के ऐप डेटा से बनाया गया।\)\s*$/i, '')
    .trim();
  const lines = cleaned
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const bulletLines = lines.filter((line) => /^[•\-\*]\s+/.test(line));
  if (bulletLines.length >= 2) {
    return bulletLines
      .map((line) => line.replace(/^[-\*]\s+/, '• ').replace(/^•\s+/, '• '))
      .join('\n');
  }
  // Non-bullet answers: one tidy paragraph.
  return lines
    .join(' ')
    .replace(/\s+([,.!?])/g, '$1')
    .replace(/\.\s*\./g, '.')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Build a plain answer from tool results (mock templates). Used when a real LLM returns empty. */
export function composeAskAnswer(messages: LlmMessage[], language: 'en' | 'hi' = 'en'): string {
  const parsed = parse(messages);
  parsed.lang = language;
  return formatPlainParagraph(compose(parsed));
}

function compose(p: Parsed): string {
  const { lang } = p;
  const lines: string[] = [];
  for (const { name, data } of p.toolMessages) {
    if (data.error) {
      lines.push(lang === 'hi' ? `यह जानकारी अभी उपलब्ध नहीं है (${str(data.error)}).` : `That information is not available right now (${str(data.error)}).`);
      continue;
    }
    if (name === 'calculate_required_rate') {
      lines.push(
        lang === 'hi'
          ? `${str(data.ballsRemaining)} गेंदों (${str(data.oversRemaining)} ओवर) में ${str(data.runsNeeded)} रन के लिए ${str(data.requiredRunRate)} रन प्रति ओवर (${str(data.runsPerBall)} प्रति गेंद) चाहिए। यह केवल गणना है, जीत की संभावना नहीं।`
          : `${str(data.runsNeeded)} runs from ${str(data.ballsRemaining)} balls (${str(data.oversRemaining)} overs) needs ${str(data.requiredRunRate)} runs per over (${str(data.runsPerBall)} per ball). This is arithmetic only, not a win probability.`,
      );
    } else if (name === 'get_win_probability') {
      // Keep Draw/Tie rows for Tests; filter other junk favourites.
      const teams = (data.teams as Array<Record<string, unknown>> | undefined) ?? [];
      const fav = sanitizeFavouriteLabel(data.favouriteTeam, data.matchTeams as unknown[] | undefined);
      const isDrawLabel = (label: string) => /^(the\s+)?(draw|tie|tied|ड्रॉ|ड्रा)$/i.test(label.trim());
      const usableTeams = teams.filter((t) => {
        const label = str(t.team).trim();
        if (!label) return false;
        if (isDrawLabel(label)) return true;
        return !isJunkFavourite(label);
      });
      const formatWinParts = (rows: Array<Record<string, unknown>>) =>
        rows.map((t) => {
          const label = str(t.team).trim();
          const name = isDrawLabel(label) ? (lang === 'hi' ? 'ड्रॉ' : 'Draw') : label;
          return `${name} ${str(t.probabilityPercent)}%`;
        });
      const hasMatchTool = p.toolMessages.some((t) => t.name === 'get_match' && !t.data.error);
      const nameOnly = wantsFavouredTeamNameOnly(p.question, data);

      if (data.available && usableTeams.length > 0) {
        const parts = formatWinParts(usableTeams);
        if (wantsMatchWinOutlook(p.question) && !nameOnly) {
          // 1st innings: complete split, e.g. "India 60%, Sri Lanka 40%" (API or score estimate).
          lines.push(`• ${parts.join(', ')}`);
        } else if (nameOnly) {
          // 2nd innings / strong position: Draw → "ड्रॉ की संभावना"; else favoured team name.
          const ranked = [...usableTeams].sort(
            (a, b) => Number(b.probabilityPercent ?? 0) - Number(a.probabilityPercent ?? 0),
          );
          const top = ranked[0]!;
          const topLabel = str(top.team).trim();
          if (isDrawLabel(topLabel)) {
            lines.push(lang === 'hi' ? 'ड्रॉ की संभावना' : 'Draw likely');
          } else {
            const matchSides = ((data.matchTeams as unknown[]) ?? [])
              .map((t) => str(t).trim())
              .filter(Boolean);
            const name =
              topLabel ||
              fav ||
              matchSides.find((s) => !isDrawLabel(s)) ||
              (lang === 'hi' ? 'फेवरेट टीम' : 'Favoured team');
            lines.push(name);
          }
        } else if (CHASE_POSSIBLE_WORDS.test(p.question) || MATCH_POSITION_WORDS.test(p.question) || hasMatchTool) {
          lines.push(
            lang === 'hi'
              ? `लाइव जीत संभावना लगभग ${parts.join(', ')} है.`
              : `Live win chance is about ${parts.join(', ')}.`,
          );
        } else {
          lines.push(
            lang === 'hi'
              ? `अनुमानित जीत संभावना लगभग ${parts.join(', ')} है.`
              : `Estimated win chance is about ${parts.join(', ')}.`,
          );
        }
      } else if (fav) {
        lines.push(fav);
      }
    } else if (name === 'get_toss_prediction') {
      if (data.tossComplete && data.tossWinner) {
        const decision =
          data.tossDecision === 'bat' || /bat/i.test(str(data.tossDecision))
            ? lang === 'hi'
              ? ' — बैटिंग चुनी'
              : ' — chose to bat'
            : data.tossDecision === 'bowl' || /bowl|field/i.test(str(data.tossDecision))
              ? lang === 'hi'
                ? ' — बॉलिंग/फील्डिंग चुनी'
                : ' — chose to bowl/field'
              : data.tossDecision
                ? ` (${str(data.tossDecision)})`
                : '';
        lines.push(
          lang === 'hi'
            ? `टॉस जीता: ${str(data.tossWinner)}${decision}.`
            : `Toss won by ${str(data.tossWinner)}${decision}.`,
        );
      } else if (!data.available) {
        lines.push(
          lang === 'hi'
            ? str(data.note) || 'टॉस अनुमान उपलब्ध नहीं — सिक्का किसी का भी हो सकता है।'
            : str(data.note) || 'No toss outlook — coin toss could go either way.',
        );
      } else if (data.lean) {
        lines.push(
          lang === 'hi'
            ? `टॉस बाकी है। पुराने फॉर्म से रुझान: ${str(data.lean)}. गारंटी नहीं।`
            : `Toss pending. Historical lean: ${str(data.lean)}. Not a guarantee.`,
        );
      } else {
        lines.push(
          lang === 'hi'
            ? str(data.note) || 'टॉस अभी बाकी है — सिक्का किसी का भी हो सकता है।'
            : str(data.note) || 'Toss still pending — coin toss could go either way.',
        );
      }
      const tossTeams = Array.isArray(data.teams) ? (data.teams as Array<Record<string, unknown>>) : [];
      if (tossTeams.some((t) => t.tossWins != null || t.tossWinPercent != null)) {
        for (const t of tossTeams) {
          const wins = t.tossWins != null ? str(t.tossWins) : null;
          const pct = t.tossWinPercent != null ? `${str(t.tossWinPercent)}%` : null;
          const bit = [wins != null ? `${wins} toss wins` : null, pct].filter(Boolean).join(', ');
          if (bit) {
            lines.push(lang === 'hi' ? `• ${str(t.team)}: ${bit}` : `• ${str(t.team)}: ${bit}`);
          }
        }
      }
      const stack = Array.isArray(data.recentTossStack)
        ? (data.recentTossStack as Array<Record<string, unknown>>)
        : [];
      if (stack.length > 0) {
        lines.push(lang === 'hi' ? 'पिछले मुकाबलों का टॉस:' : 'Recent meetings — toss:');
        for (const row of stack.slice(0, 5)) {
          const when = str(row.date);
          const who = str(row.tossWinner) || str(row.tossText);
          const fx = str(row.fixture);
          lines.push(
            lang === 'hi'
              ? `• ${when ? `${when}: ` : ''}${fx}${who ? ` — टॉस ${who}` : ''}`
              : `• ${when ? `${when}: ` : ''}${fx}${who ? ` — toss ${who}` : ''}`,
          );
        }
      }
    } else if (name === 'project_score') {
      if (!data.available) {
        lines.push(
          lang === 'hi'
            ? `अनुमानित स्कोर नहीं मिल सका${data.note ? ` (${str(data.note)})` : ''}.`
            : `Could not project a score${data.note ? ` (${str(data.note)})` : ''}.`,
        );
      } else if (data.projectionMethod === 'actual_innings' || data.phase === 'completed_innings') {
        const total = str(data.projectedScore ?? data.currentScore);
        const ov = str(data.overs ?? '50');
        const wk = data.wickets != null ? str(data.wickets) : null;
        const tgt = data.estimatedChaseTargetIfFinishNearProjection;
        lines.push(
          lang === 'hi'
            ? `${str(data.team)} ne ${ov} overs me ${total} runs banaye${wk != null ? ` (${wk} wicket)` : ''}.` +
              (tgt != null ? ` Chase target ~${str(tgt)}.` : '')
            : `${str(data.team)} scored ${total} in ${ov} overs${wk != null ? ` (${wk} wkts)` : ''}.` +
              (tgt != null ? ` Chase target about ${str(tgt)}.` : ''),
        );
      } else if (data.chaseActive) {
        if (CHASE_POSSIBLE_WORDS.test(p.question)) {
          lines.push(...describeChasePossibleOutlook(data, lang));
        } else {
          lines.push(...describeChaseTargetAnswer(data, lang, p.question));
        }
      } else if (TARGET_WORDS.test(p.question)) {
        // Tight band only (224-226). Ignore absurd scenario spreads in projectedLow/High.
        const midT = Number(data.projectedScore ?? data.estimatedChaseTargetIfFinishNearProjection);
        let lowT = Number(data.projectedLow);
        let highT = Number(data.projectedHigh);
        if (!Number.isFinite(midT)) {
          lines.push(
            lang === 'hi'
              ? `Estimated target abhi nahi mil saka. Score abhi ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.overs)} ov).`
              : `Could not estimate a target yet. Now ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.overs)} ov).`,
          );
        } else {
          if (!Number.isFinite(lowT) || !Number.isFinite(highT) || highT - lowT > 4 || highT - lowT < 0) {
            lowT = midT - 1;
            highT = midT + 1;
          }
          const band = `${str(lowT)}-${str(highT)}`;
          const usedWinPro = data.projectionMethod === 'latiyal_projection';
          const sourceBit = usedWinPro
            ? lang === 'hi'
              ? ' Win Probability board ke "1st Inning Total Runs" line jaisa.'
              : ' Same as the Win Probability "1st Inning Total Runs" line.'
            : data.battingWinPercent != null
              ? lang === 'hi'
                ? ` Live win% (~${str(data.battingWinPercent)}%) + current pace se.`
                : ` From live win% (~${str(data.battingWinPercent)}%) + current pace.`
              : lang === 'hi'
                ? ' Abhi sirf current pace (RR) se — 1st Inning Total line nahi mili.'
                : ' From current pace (RR) only — no 1st Inning Total line yet.';
          lines.push(
            lang === 'hi'
              ? `Estimated target around ${band} ho sakta hai. Score abhi ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.overs)} ov, RR ${str(data.runRate)}).${sourceBit} Sirf estimate.`
              : `Estimated target about ${band}. Now ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.overs)} ov, RR ${str(data.runRate)}).${sourceBit} Estimate only.`,
          );
        }
      } else {
        const mid = Number(data.projectedScore);
        let low = Number(data.projectedLow);
        let high = Number(data.projectedHigh);
        if (Number.isFinite(mid) && (!Number.isFinite(low) || !Number.isFinite(high) || high - low > 4 || high - low < 0)) {
          low = mid - 1;
          high = mid + 1;
        }
        const band =
          Number.isFinite(low) && Number.isFinite(high) && low !== high
            ? `${str(low)}-${str(high)}`
            : str(data.projectedScore);
        const winBit =
          data.battingWinPercent != null && data.latiyalProjectedScore == null
            ? lang === 'hi'
              ? ` (win% ~${str(data.battingWinPercent)}%)`
              : ` (win% ~${str(data.battingWinPercent)}%)`
            : '';
        lines.push(
          lang === 'hi'
            ? `Anumanit score lagbhag ${band}${winBit} — abhi ${str(data.currentScore)}/${str(data.wickets ?? '-')}, RR ${str(data.runRate)}.`
            : `Projected score about ${band}${winBit} (now ${str(data.currentScore)}/${str(data.wickets ?? '-')}, RR ${str(data.runRate)}).`,
        );
      }
      // Optional next-balls tip during 1st innings — never brand the feed vendor in the reply.
      if (!data.chaseActive && data.nextBallsWindow && typeof data.nextBallsWindow === 'object') {
        const win = data.nextBallsWindow as { balls?: unknown; runs?: unknown };
        const tipBalls = Number(win.balls);
        // Ignore absurd session tips (e.g. more balls than a full T20 innings left).
        if (Number.isFinite(tipBalls) && tipBalls > 0 && tipBalls <= 60) {
          lines.push(
            lang === 'hi'
              ? `Agle ${str(win.balls)} balls me ~${str(win.runs)} runs ban sakte hain (estimate).`
              : `About ${str(win.runs)} runs possible in the next ${str(win.balls)} balls (estimate).`,
          );
        }
      }
      if (data.earlyInnings && data.available && !data.chaseActive) {
        lines.push(
          lang === 'hi'
            ? 'Pari bahut shuruati hai — ye projection jaldi change ho sakta hai.'
            : 'Very early innings — this projection can change quickly.',
        );
      }
    } else if (name === 'get_first_overs_score') {
      if (data.mode === 'upcoming_innings') {
        lines.push(
          lang === 'hi'
            ? `${str(data.team)} ki pehli ${str(data.oversRequested)} overs abhi shuru nahi hui (agli innings / chase).` +
              (data.firstInningsScore != null
                ? ` Dusri taraf ka score ${str(data.firstInningsScore)} — target ~${str(data.estimatedChaseTarget ?? Number(data.firstInningsScore) + 1)}.`
                : '') +
              ` Jab unki batting shuru hogi tab live powerplay estimate milega.`
            : `${str(data.team)} have not started their first ${str(data.oversRequested)} overs yet (next innings / chase).` +
              (data.firstInningsScore != null
                ? ` Other innings: ${str(data.firstInningsScore)} — target about ${str(data.estimatedChaseTarget ?? Number(data.firstInningsScore) + 1)}.`
                : '') +
              ` A live powerplay estimate will be available once they bat.`,
        );
      } else if (
        data.mode === 'rr_at_milestone' ||
        data.mode === 'rr_scaled_split' ||
        (data.projectionMethod === 'live_rr' && data.phaseDone && data.rangeText)
      ) {
        lines.push(
          lang === 'hi'
            ? `Pehle ${str(data.oversRequested)} overs ka RR/score se estimate ~${str(data.rangeText)} runs (mid ${str(data.estimatedPhaseTotalMid)}). Abhi ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.currentOvers)} ov). Over history/prediction missing thi — calculator estimate.`
            : `First ${str(data.oversRequested)} overs estimate from live RR/score: about ${str(data.rangeText)} (mid ${str(data.estimatedPhaseTotalMid)}). Now ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.currentOvers)} ov). Over history/prediction missing — calculator estimate.`,
        );
      } else if (data.mode === 'phase_complete_no_split') {
        lines.push(
          lang === 'hi'
            ? `Pehle ${str(data.oversRequested)} overs complete ho chuke hain, lekin over-by-over history nahi mili isliye exact pehle-${str(data.oversRequested)} total alag nahi bata sakte. Innings score: ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.currentOvers)} ov).`
            : `First ${str(data.oversRequested)} overs are complete, but over-by-over history was not available to isolate that exact total. Innings score: ${str(data.currentScore)}/${str(data.wickets ?? '-')} after ${str(data.currentOvers)} overs.`,
        );
      } else if (data.mode === 'in_progress_no_estimate') {
        lines.push(
          lang === 'hi'
            ? `Pehle ${str(data.oversRequested)} overs abhi complete nahi hue — ${str(data.team)} abhi ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.currentOvers)} ov). Projection fields abhi missing hain.`
            : `First ${str(data.oversRequested)} overs are not finished yet — ${str(data.team)} are ${str(data.currentScore)}/${str(data.wickets ?? '-')} after ${str(data.currentOvers)} overs. Projection fields are unavailable right now.`,
        );
      } else if (!data.available) {
        lines.push(
          lang === 'hi'
            ? `Pehle ${str(data.oversRequested)} overs ka estimate abhi nahi ban saka — live RR / projection fields missing. Abhi ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.currentOvers)} ov).`
            : `Could not estimate first ${str(data.oversRequested)} overs yet — need live RR or projection fields. Now ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.currentOvers)} ov).`,
        );
      } else if (data.mode === 'actual' || data.phaseDone) {
        lines.push(
          lang === 'hi'
            ? `${str(data.team)} ne pehle ${str(data.oversRequested)} overs me ${str(data.runsSoFar ?? data.estimatedPhaseTotalMid)} runs banaye.`
            : `${str(data.team)} scored ${str(data.runsSoFar ?? data.estimatedPhaseTotalMid)} runs in the first ${str(data.oversRequested)} overs.`,
        );
      } else {
        const method = str(data.projectionMethod);
        const oversReq = Number(data.oversRequested) || 0;
        const phaseWord =
          data.phaseLabel === 'powerplay' || oversReq === 6
            ? lang === 'hi'
              ? ' overs / powerplay'
              : ' overs / powerplay'
            : lang === 'hi'
              ? ' overs'
              : ' overs';
        // Incomplete milestone (e.g. ask first 40 while on 34.2) — never claim a finished total.
        lines.push(
          lang === 'hi'
            ? `Pehle ${str(data.oversRequested)}${phaseWord} abhi complete nahi hue — ${str(data.team)} abhi ${str(data.currentScore)}/${str(data.wickets ?? '-')} (${str(data.currentOvers)} ov). Pehle ${str(data.oversRequested)} overs me roughly ${str(data.rangeText)} runs nikal sakte hain (mid ${str(data.estimatedPhaseTotalMid)}).`
            : `First ${str(data.oversRequested)}${phaseWord} are not finished yet — ${str(data.team)} are ${str(data.currentScore)}/${str(data.wickets ?? '-')} after ${str(data.currentOvers)} overs. About ${str(data.rangeText)} runs possible through the first ${str(data.oversRequested)} overs (mid ${str(data.estimatedPhaseTotalMid)}).`,
        );
        // Session tip only when remaining balls roughly match this milestone (skip junk like 48 balls left at 9/10 ov).
        if (method === 'latiyal_session' && data.nextBallsWindow && typeof data.nextBallsWindow === 'object') {
          const win = data.nextBallsWindow as { balls?: unknown; runs?: unknown };
          const tipBalls = Number(win.balls);
          const currentOv = Number(data.currentOvers);
          const leftOv =
            Number.isFinite(oversReq) && Number.isFinite(currentOv) ? Math.max(0, oversReq - currentOv) : null;
          const expectedBalls = leftOv != null ? Math.ceil(leftOv * 6) : null;
          const tipOk =
            Number.isFinite(tipBalls) &&
            tipBalls > 0 &&
            tipBalls <= 60 &&
            (expectedBalls == null || tipBalls <= expectedBalls + 6);
          if (tipOk) {
            lines.push(
              lang === 'hi'
                ? `Is ${str(data.oversRequested)}-over session me ~${str(win.balls)} balls bachi, ~${str(win.runs)} runs aur.`
                : `~${str(win.runs)} more runs in the remaining ~${str(win.balls)} balls of this ${str(data.oversRequested)}-over session.`,
            );
          }
        }
      }
    } else if (name === 'project_next_overs') {
      if (!data.available) {
        lines.push(lang === 'hi' ? 'अगले ओवरों का अनुमान नहीं बन सका।' : 'Could not estimate the next overs.');
      } else if (data.ballsAhead != null) {
        lines.push(
          lang === 'hi'
            ? `Agle ${str(data.ballsAhead)} balls me roughly ${str(data.rangeText)} runs (mid ${str(data.estimatedRunsMid)}, RR ~${str(data.blendedRunRate)}).`
            : `About ${str(data.rangeText)} runs in the next ${str(data.ballsAhead)} balls (mid ${str(data.estimatedRunsMid)}, RR ~${str(data.blendedRunRate)}).`,
        );
      } else {
        lines.push(
          lang === 'hi'
            ? `Agle ${str(data.oversAhead)} overs me roughly ${str(data.rangeText)} runs aa sakte hain (mid ${str(data.estimatedRunsMid)}).`
            : `About ${str(data.rangeText)} runs in the next ${str(data.oversAhead)} overs (mid ${str(data.estimatedRunsMid)}).`,
        );
      }
      const feedWin = data.latiyalNextBallsWindow as { balls?: unknown; runs?: unknown } | null | undefined;
      if (feedWin?.balls != null && feedWin?.runs != null) {
        lines.push(
          lang === 'hi'
            ? `Agle ${str(feedWin.balls)} balls me ~${str(feedWin.runs)} runs ban sakte hain.`
            : `About ${str(feedWin.runs)} runs possible in the next ${str(feedWin.balls)} balls.`,
        );
      }
    } else if (name === 'get_live_matches') {
      const matches = (data.matches as Array<Record<string, unknown>> | undefined) ?? [];
      const filter = data.filtered as {
        league?: string | null;
        team?: string | null;
        team1?: string | null;
        team2?: string | null;
      } | undefined;
      if (filter) {
        const hi = lang === 'hi';
        const label =
          filter.league ||
          (filter.team1 && filter.team2 ? `${filter.team1} vs ${filter.team2}` : filter.team) ||
          (hi ? 'मैच' : 'Match');
        const upcoming = (data.upcoming as Array<Record<string, unknown>> | undefined) ?? [];
        if (matches.length > 0) {
          for (const m of matches.slice(0, 3)) {
            lines.push(describeMatch(m, lang));
          }
        } else if (upcoming.length > 0) {
          for (const m of upcoming.slice(0, 3)) {
            const vs = ((m.teams as unknown[] | undefined) ?? []).map(str).filter(Boolean).join(' vs ');
            const when = [str(m.date), str(m.time)].filter(Boolean).join(' ');
            lines.push(`${label}: ${vs}${when ? ` — ${when}` : ''}`);
            if (str(m.venue)) lines.push(`${hi ? 'मैदान' : 'Venue'}: ${str(m.venue)}`);
          }
        } else {
          lines.push(
            hi
              ? `${label} का कोई लाइव या आने वाला मैच अभी फीड में नहीं मिला।`
              : `No live or upcoming ${label} match found in the feed right now.`,
          );
        }
      } else if (matches.length === 0) {
        lines.push(lang === 'hi' ? 'अभी कोई मैच लाइव नहीं है।' : 'No matches are live right now.');
      } else if (
        // Vague ask fell through to the live board — ask which match; do not dump NZ domestic scores.
        matches.length > 1 &&
        !LIVE_MATCHES_WORDS.test(p.question) &&
        !TOSS_WORDS.test(p.question) &&
        !filter
      ) {
        const names = matches.slice(0, 6).map((m) => {
          const teams = ((m.teams as unknown[] | undefined) ?? []).map(str).filter(Boolean);
          return teams.join(lang === 'hi' ? ' बनाम ' : ' vs ') || 'Match';
        });
        lines.push(
          lang === 'hi'
            ? `अभी ${matches.length} मैच लाइव हैं — आप किस मैच के बारे में पूछ रहे हैं? ${names.join('; ')}.`
            : `${matches.length} matches are live — which one do you mean? ${names.join('; ')}.`,
        );
      } else if (TOSS_WORDS.test(p.question)) {
        const tossLines: string[] = [];
        for (const m of matches.slice(0, 8)) {
          const teams = (m.teams as unknown[] | undefined)?.map(str).filter(Boolean) ?? [];
          const vs = teams.join(' vs ') || 'Match';
          const note = str(m.note) || str(m.statusDetail);
          const tossWin = extractTossWinnerFromText(note);
          if (tossWin) {
            tossLines.push(
              lang === 'hi'
                ? `${vs}: टॉस ${tossWin} ने जीता${/bat/i.test(note) ? ' (बैटिंग)' : /bowl|field/i.test(note) ? ' (बॉलिंग/फील्डिंग)' : ''}.`
                : `${vs}: toss won by ${tossWin}${/bat/i.test(note) ? ' (bat)' : /bowl|field/i.test(note) ? ' (bowl/field)' : ''}.`,
            );
          } else if (/toss/i.test(note)) {
            tossLines.push(`${vs}: ${note}`);
          }
        }
        if (tossLines.length) {
          lines.push(lang === 'hi' ? 'आज लाइव मैचों का टॉस:' : "Today's live toss results:");
          lines.push(...tossLines.map((l) => `• ${l}`));
        } else {
          lines.push(
            lang === 'hi'
              ? 'लाइव मैचों में टॉस विजेता अभी फीड में साफ़ नहीं मिला।'
              : 'Toss winners are not clear in the live feed yet.',
          );
        }
      } else {
        lines.push(lang === 'hi' ? `अभी ${matches.length} मैच लाइव हैं:` : `${matches.length} match(es) live now:`);
        for (const m of matches.slice(0, 5)) lines.push(`- ${describeMatch(m, lang)}`);
      }
    } else if (name === 'get_upcoming_matches') {
      lines.push(...describeUpcomingMatches(data, lang));
    } else if (name === 'get_recent_matches') {
      lines.push(...describeRecentMatches(data, lang));
    } else if (name === 'get_pitch_conditions') {
      const hi = lang === 'hi';
      const teams = ((data.teams as Array<string | null> | undefined) ?? []).filter(Boolean) as string[];
      const vs = teams.join(hi ? ' बनाम ' : ' vs ') || (hi ? 'इस मैच' : 'this match');
      const venue = data.venue as Record<string, unknown> | undefined;
      const venueLabel =
        [str(venue?.name), str(venue?.city)].filter((x) => x && x !== '-').join(', ') || (hi ? 'मैदान' : 'venue');
      const scoring = (data.scoringPattern as Record<string, unknown> | undefined) ?? {};
      const adv = (data.advantage as Record<string, unknown> | undefined) ?? {};
      const toss = (data.toss as Record<string, unknown> | undefined) ?? {};
      if (!data.available) {
        lines.push(
          hi
            ? `${vs} की पिच/मैदान रिपोर्ट अभी फीड में नहीं मिली। मैच खोलकर फिर पूछें।`
            : `Pitch/venue report for ${vs} is not in the feed yet. Open the match and ask again.`,
        );
      } else {
        lines.push(hi ? `• मैदान: ${venueLabel}` : `• Venue: ${venueLabel}`);
        if (data.pitchText) lines.push(hi ? `• पिच: ${str(data.pitchText)}` : `• Pitch: ${str(data.pitchText)}`);
        if (data.weatherText) lines.push(hi ? `• मौसम: ${str(data.weatherText)}` : `• Weather: ${str(data.weatherText)}`);
        if (scoring.available) {
          const lean =
            scoring.lean === 'bat_first'
              ? hi
                ? 'पहले बल्लेबाजी फायदेमंद'
                : 'favours batting first'
              : scoring.lean === 'chase'
                ? hi
                  ? 'चेज़/पीछा फायदेमंद'
                  : 'favours chasing'
                : scoring.lean === 'even'
                  ? hi
                    ? 'बैट-फर्स्ट और चेज़ लगभग बराबर'
                    : 'bat-first vs chase roughly even'
                  : null;
          const bits = [
            scoring.matches != null ? (hi ? `${str(scoring.matches)} मैच` : `${str(scoring.matches)} matches`) : null,
            scoring.averageFirstInningsScore != null
              ? hi
                ? `पहली पारी औसत ~${str(scoring.averageFirstInningsScore)}`
                : `avg 1st inns ~${str(scoring.averageFirstInningsScore)}`
              : null,
            scoring.batFirstWins != null || scoring.chasingWins != null
              ? hi
                ? `बैट-फर्स्ट जीत ${str(scoring.batFirstWins ?? '-')} / चेज़ ${str(scoring.chasingWins ?? '-')}`
                : `bat-first wins ${str(scoring.batFirstWins ?? '-')} / chase ${str(scoring.chasingWins ?? '-')}`
              : null,
            lean,
          ].filter(Boolean);
          if (bits.length) {
            lines.push(hi ? `• वेन्यू पैटर्न: ${bits.join('; ')}.` : `• Venue pattern: ${bits.join('; ')}.`);
          }
        }
        if (!data.pitchText && !data.weatherText && !scoring.available) {
          lines.push(
            hi
              ? '• विस्तृत पिच टेक्स्ट अभी API में नहीं है — सिर्फ मैदान नाम मिला।'
              : '• Detailed pitch text not in the API yet — only venue name available.',
          );
        }
        if (toss.winner) {
          lines.push(
            hi
              ? `• टॉस: ${str(toss.winner)}${toss.decision ? ` (${str(toss.decision)})` : ''}.`
              : `• Toss: ${str(toss.winner)}${toss.decision ? ` (${str(toss.decision)})` : ''}.`,
          );
        }
        if (adv.favouredSide) {
          lines.push(
            hi
              ? `• फायदा lean: ${str(adv.favouredSide)} — ${str(adv.reason)}`
              : `• Advantage lean: ${str(adv.favouredSide)} — ${str(adv.reason)}`,
          );
        } else if (adv.reason) {
          lines.push(hi ? `• फायदा: ${str(adv.reason)}` : `• Advantage: ${str(adv.reason)}`);
        }
        lines.push(
          hi
            ? 'अनुमान है (Latiyal पिच/वेन्यू डेटा) — मैच का नतीजा तय नहीं।'
            : 'Estimate from Latiyal pitch/venue data — not a guaranteed match result.',
        );
      }
      const teamsInfo = data.teamsInfo as Array<Record<string, unknown>> | null | undefined;
      if (Array.isArray(teamsInfo)) {
        if (teamsInfo.length === 0) {
          lines.push(
            hi
              ? `• टीम: ${vs} — Playing XI/स्क्वाड अभी फीड में नहीं है।`
              : `• Teams: ${vs} — Playing XI / squads are not in the feed yet.`,
          );
        }
        for (const t of teamsInfo) {
          const kind =
            t.source === 'playing_xi'
              ? hi ? 'Playing XI' : 'Playing XI'
              : hi ? 'स्क्वाड (XI कन्फर्म नहीं)' : 'squad (XI not confirmed)';
          lines.push(`• ${str(t.team)} — ${kind}: ${((t.players as unknown[]) ?? []).map(str).join(', ')}`);
        }
      }
    } else if (name === 'suggest_fantasy_xi') {
      const teams = (data.teams as Array<string | null> | undefined) ?? [];
      const vs = teams.filter(Boolean).join(lang === 'hi' ? ' बनाम ' : ' vs ') || 'this match';
      const xi = (data.suggestedXi as Array<Record<string, unknown>> | undefined) ?? [];
      const source = str(data.source);
      const focus = str(data.focus) || 'xi';
      const formAsk =
        focus === 'batter' ||
        focus === 'bowler' ||
        FIXTURE_PLAYER_FORM_WORDS.test(p.question) ||
        /chalega|top\s+(?:5\s+)?(?:batter|player)|jyada\s+point|points?\s*dega|point\s*dega|पॉ?इंट/i.test(p.question);
      if (!data.available || xi.length === 0) {
        lines.push(
          lang === 'hi'
            ? `${vs} के लिए इस मैच की Fantasy XI अभी API में नहीं है, और पुराना फॉर्म/टॉप 11 भी नहीं मिला। Playing XI आने पर फिर पूछें।`
            : `No Fantasy XI for ${vs} in this match's API yet, and archive form/top 11 was also empty. Ask again when Playing XI is published.`,
        );
      } else if (source === 'latiyal_series_stats' || focus === 'batter' || focus === 'bowler') {
        const stats = (data.seriesStats as Record<string, Array<Record<string, unknown>>> | undefined) ?? {};
        const ranked =
          source === 'latiyal_series_stats'
            ? ((focus === 'bowler' ? stats.mostWickets : stats.mostRuns) ?? xi).slice(0, 3)
            : xi.slice(0, 3);
        const names = ranked.map((row) => str(row.name)).filter(Boolean);
        const lead = names[0];
        const rest = names.slice(1);
        if (lead) {
          const others =
            rest.length === 0
              ? ''
              : rest.length === 1
                ? rest[0]
                : `${rest.slice(0, -1).join(', ')} aur ${rest[rest.length - 1]}`;
          const othersEn =
            rest.length === 0
              ? ''
              : rest.length === 1
                ? rest[0]
                : `${rest.slice(0, -1).join(', ')} and ${rest[rest.length - 1]}`;
          if (focus === 'bowler') {
            lines.push(
              lang === 'hi'
                ? `• ${lead} ka form accha hai — yeh wicket le sakte hain.` +
                    (others ? ` ${others} bhi form mein hain.` : '')
                : `• ${lead} is in good form — they can take wickets.` +
                    (othersEn ? ` ${othersEn} are also in form.` : ''),
            );
          } else {
            lines.push(
              lang === 'hi'
                ? `• ${lead} ka form accha hai — yeh run bana sakte hain.` +
                    (others ? ` ${others} bhi form mein hain.` : '')
                : `• ${lead} is in good form — they can score runs.` +
                    (othersEn ? ` ${othersEn} are also in form.` : ''),
            );
          }
          ranked.forEach((row, i) => {
            const fig = str(row.valueText ?? row.value);
            const bit = fig ? ` — ${fig}` : '';
            lines.push(`• ${i + 1}. ${str(row.name)}${bit}`);
          });
        }
      } else if (formAsk) {
        const src = str(data.source);
        const fromLive = /scorecard|live|playing_xi|squad/i.test(src);
        lines.push(
          lang === 'hi'
            ? fromLive
              ? `${vs} — लाइव स्कोरकार्ड/XI से टॉप पॉइंट lean (अनुमान):`
              : `${vs} — पुराने स्कोर/फॉर्म से टॉप पिक्स (अनुमान, कैलकुलेशन जैसा):`
            : fromLive
              ? `${vs} — top fantasy-point leans from live scorecard/XI (estimate):`
              : `${vs} — top picks from recent archive form (estimate):`,
        );
        xi.slice(0, 5).forEach((row, i) => {
          const why = row.reason ? ` — ${str(row.reason)}` : '';
          const bit = row.team ? ` (${str(row.team)})` : '';
          lines.push(`${i + 1}. ${str(row.name)}${bit}${why}`);
        });
        if (data.captain) {
          lines.push(
            lang === 'hi'
              ? `कैप्टन lean: ${str(data.captain)}${data.viceCaptain ? ` · VC: ${str(data.viceCaptain)}` : ''} (फॉर्म से).`
              : `Captain lean: ${str(data.captain)}${data.viceCaptain ? ` · VC: ${str(data.viceCaptain)}` : ''} (from form).`,
          );
        }
        lines.push(
          lang === 'hi'
            ? 'पुराने रन/विकेट पर आधारित सुझाव है — गारंटी नहीं।'
            : 'Based on past runs/wickets — not a guarantee.',
        );
      } else {
        const srcNote =
          source === 'latiyal_playing_xi'
            ? lang === 'hi'
              ? 'Latiyal Playing XI से'
              : 'from Latiyal Playing XI'
            : source === 'latiyal_squads'
              ? lang === 'hi'
                ? 'मैच स्क्वाड से (XI कन्फर्म नहीं)'
                : 'from match squads (XI not confirmed)'
              : source === 'history_h2h'
                ? lang === 'hi'
                  ? 'XI अभी नहीं — दोनों टीमों के पुराने हेड-टू-हेड मैचों के खिलाड़ियों से'
                  : 'XI not out yet — from players in past head-to-head matches'
              : source === 'history_form'
                ? lang === 'hi'
                  ? 'इस मैच की XI अभी नहीं — पुराने फॉर्म/टॉप 11 से'
                  : 'this match XI not out yet — from older archive form/top 11'
                : lang === 'hi'
                  ? 'संग्रह फॉर्म + उपलब्ध स्क्वाड से अनुमान'
                  : 'estimated from archive form (+ squads when present)';
        lines.push(
          lang === 'hi'
            ? `${vs} — सुझाई Fantasy XI (${srcNote}):`
            : `${vs} — suggested fantasy XI (${srcNote}):`,
        );
        xi.slice(0, 11).forEach((row, i) => {
          const why = row.reason ? ` — ${str(row.reason)}` : '';
          const bit = row.team ? ` (${str(row.team)})` : '';
          lines.push(`${i + 1}. ${str(row.name)}${bit}${why}`);
        });
        if (data.captain || data.viceCaptain) {
          lines.push(
            lang === 'hi'
              ? `C: ${str(data.captain) || '—'} · VC: ${str(data.viceCaptain) || '—'} (अनुमान).`
              : `C: ${str(data.captain) || '—'} · VC: ${str(data.viceCaptain) || '—'} (estimate).`,
          );
        }
        lines.push(
          lang === 'hi'
            ? 'यह सुझाव है, गारंटी नहीं — ऐप नियम और अंतिम Playing XI चेक करें।'
            : 'Suggestion only — check app rules and the final Playing XI.',
        );
      }
    } else if (name === 'get_icc_rankings') {
      lines.push(...describeHistory(name, data, lang, p.question));
    } else if (name === 'get_match') {
      if (NEXT_WICKET_WORDS.test(p.question)) {
        lines.push(...describeNextWicketOutlook(data, lang));
      } else if (wantsMatchWinOutlook(p.question)) {
        // Who-wins / win-chance / strong-position are answered by get_win_probability — skip score dump.
      } else if (
        CHASE_POSSIBLE_WORDS.test(p.question) ||
        WIN_PROB_WORDS.test(p.question) ||
        MATCH_POSITION_WORDS.test(p.question)
      ) {
        lines.push(...describeChasePossibleOutlook(data, lang));
        if (/dew/i.test(p.question)) {
          lines.push(
            lang === 'hi'
              ? 'ओस अक्सर दूसरी पारी में बल्लेबाजी आसान कर सकती है, लेकिन पिच/मौसम फीड पर निर्भर है — गारंटी नहीं।'
              : 'Dew can help the side batting second by making bowling harder later, but it depends on conditions — not a guarantee.',
          );
        }
      } else if (CHASE_FINISH_WORDS.test(p.question) || (TARGET_WORDS.test(p.question) && isChaseContext(data))) {
        lines.push(...describeChaseTargetAnswer(data, lang, p.question));
      } else if (OVERS_LEFT_WORDS.test(p.question)) {
        lines.push(...describeOversLeft(data, lang));
      } else if (LAST_OVERS_WORDS.test(p.question)) {
        lines.push(describeMatch(data, lang, 'summary'));
        lines.push(
          lang === 'hi'
            ? 'पिछले कुछ ओवरों का exact रन-तोड़ फीड में अलग से नहीं मिला — हाल की गेंदें / कमेंट्री देखें।'
            : 'Exact runs in the last few overs are not split out in this feed — see recent balls/commentary below if available.',
        );
      } else {
        const focus = wantsLiveRequiredRate(p.question) ? 'rate' : BATTER_WORDS.test(p.question) ? 'batters' : 'summary';
        lines.push(describeMatch(data, lang, focus));
      }
    } else if (name === 'get_scorecard') {
      // Skip scorecard dump when get_match already covered current batters (avoids label/list double answer).
      const matchAlreadyCoveredBatters =
        BATTER_WORDS.test(p.question) && p.toolMessages.some((t) => t.name === 'get_match' && !t.data.error);
      if (matchAlreadyCoveredBatters) {
        // no-op
      } else if (BATTER_WORDS.test(p.question)) {
        const innings = (data.innings as Array<Record<string, unknown>> | undefined) ?? [];
        const last = innings[innings.length - 1];
        const batting = ((last?.batting as Array<Record<string, unknown>>) ?? []).filter((b) => !b.out);
        if (batting.length > 0) {
          const bits = batting.slice(0, 2).map((b) =>
            lang === 'hi'
              ? `${str(b.name)} ${str(b.runs)} (${str(b.balls)} गेंद)`
              : `${str(b.name)} ${str(b.runs)} (${str(b.balls)} balls)`,
          );
          lines.push(
            lang === 'hi'
              ? `${str(last.team)} के मौजूदा बल्लेबाज ${bits.join(' और ')} हैं.`
              : `${str(last.team)} currently have ${bits.join(' and ')} at the crease.`,
          );
        }
      } else {
        const tops: string[] = [];
        for (const inn of (data.innings as Array<Record<string, unknown>> | undefined) ?? []) {
          const batting = ((inn.batting as Array<Record<string, unknown>>) ?? [])
            .slice()
            .sort((a, b) => Number(b.runs) - Number(a.runs));
          const top = batting[0];
          if (top) {
            tops.push(
              lang === 'hi'
                ? `${str(inn.team)} (${str(inn.score)}) में सबसे ज्यादा रन ${str(top.name)} के ${str(top.runs)} (${str(top.balls)} गेंद)`
                : `${str(top.name)} leads ${str(inn.team)} (${str(inn.score)}) with ${str(top.runs)} (${str(top.balls)} balls)`,
            );
          }
        }
        if (tops.length) {
          lines.push(lang === 'hi' ? `${tops.join('; ')}.` : `${tops.join('; ')}.`);
        }
      }
    } else if (name === 'get_recent_commentary') {
      // Next-wicket answers already weave pace/aggressive shots from the live situation;
      // skip dumping raw ball list unless the user asked for commentary.
      if (!NEXT_WICKET_WORDS.test(p.question)) {
        const items = (data.items as Array<Record<string, unknown>> | undefined) ?? [];
        if (items.length > 0) {
          const bits = items
            .slice(0, 4)
            .map((item) => `${str(item.over)} ${str(item.text)}`.trim())
            .filter(Boolean);
          lines.push(
            lang === 'hi'
              ? `हाल की गेंदें — ${bits.join('; ')}.`
              : `Recent balls — ${bits.join('; ')}.`,
          );
        }
      }
    } else if (HISTORY_TOOLS.has(name)) {
      lines.push(...describeHistory(name, data, lang, p.question));
    }
  }
  if (lines.length === 0) {
    if (wantsPlayerHistory(p.question) || wantsEventResults(p.question)) {
      lines.push(
        lang === 'hi'
          ? 'ऐतिहासिक आंकड़ों के लिए AI_HISTORY_ENABLED=true चाहिए और Cricsheet डेटा आयात होना चाहिए।'
          : 'Archive answers need AI_HISTORY_ENABLED=true and imported Cricsheet history in the API database.',
      );
    } else {
      lines.push(lang === 'hi' ? 'मुझे इसका उत्तर देने के लिए डेटा नहीं मिला।' : 'I could not find data to answer that.');
    }
  }
  // Prefer newline join so `• Label:` blocks stay point-by-point for the app.
  const hasBullets = lines.some((line) => line.includes('\n') || /^[•\-\*]\s+/.test(line.trim()));
  return formatPlainParagraph(hasBullets ? lines.join('\n') : lines.join(' '));
}

/** Deterministic provider for development and a ₹0 budget: picks tools by keywords, answers from templates. */
export class MockLlmProvider implements LlmProvider {
  readonly name = 'mock' as const;
  readonly model = 'mock';
  readonly mocked = true;

  async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
    const parsed = parse(request.messages);
    const promptTokens = estimateTokens(JSON.stringify(request.messages));
    const available = new Set(request.tools.map((t) => t.name));
    if (parsed.toolMessages.length === 0 && available.size > 0) {
      const toolCalls = plan(parsed, available).filter((call) => available.has(call.name));
      if (toolCalls.length > 0) {
        return { content: null, toolCalls, usage: { promptTokens, completionTokens: estimateTokens(JSON.stringify(toolCalls)) } };
      }
    }
    const content = compose(parsed);
    return { content, toolCalls: [], usage: { promptTokens, completionTokens: estimateTokens(content) } };
  }
}
