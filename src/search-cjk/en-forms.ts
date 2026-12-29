/**
 * The regular and irregular forms of an English word: plural, third person,
 * past, -ing. Pure, no dictionary.
 *
 * Not a stemmer: cutting endings off both sides lands unrelated short words on
 * one key (comment / come, car / care, notes / not). This guesses the base,
 * then spells out its forms, and whole words are compared. A base guessed
 * wrong is no English word, so no text holds it.
 */

/** One word per line with its irregular forms. */
const IRREGULAR = `
be was were been
become became
begin began begun
bite bit bitten
blow blew blown
break broke broken
bring brought
build built
buy bought
catch caught
choose chose chosen
come came
cut cutting
deal dealt
dig dug
do did done
draw drew drawn
drink drank drunk
drive drove driven
eat ate eaten
fall fell fallen
feed fed
feel felt
fight fought
find found
fly flew flown
forget forgot forgotten
freeze froze frozen
get got gotten
give gave given
go went gone
grow grew grown
hang hung
have had has
hear heard
hide hid hidden
hold held
keep kept
know knew known
lead led
leave left
lend lent
lose lost
make made
mean meant
meet met
pay paid
ride rode ridden
ring rang rung
rise rose risen
run ran
say said
see saw seen
sell sold
send sent
shake shook shaken
shoot shot
show showed shown
sing sang sung
sit sat
sleep slept
speak spoke spoken
spend spent
stand stood
steal stole stolen
stick stuck
strike struck
swear swore sworn
swim swam swum
take took taken
teach taught
tear tore torn
tell told
think thought
throw threw thrown
understand understood
wake woke woken
wear wore worn
win won
write wrote written
child children
foot feet
knife knives
leaf leaves
life lives
man men
mouse mice
person people
shelf shelves
tooth teeth
wife wives
woman women
`.trim().split('\n').map((line) => line.split(" "));

const IRREGULAR_BASE = new Map<string, string[]>();
const IRREGULAR_FORMS = new Map<string, string[]>();
for (const row of IRREGULAR) {
    IRREGULAR_FORMS.set(row[0]!, row);
    for (const form of row) IRREGULAR_BASE.set(form, [...(IRREGULAR_BASE.get(form) ?? []), row[0]!]);
}

/** Look inflected but are words of their own. */
const WHOLE_WORDS = new Set((
    "news canvas lens gas bus plus yes this his hers its thus always perhaps besides series species physics maths mathematics christmas texas paris " +
    "https cors css js aws ios dns sms gps evening during nothing something anything everything sibling ceiling pudding hundred sacred naked bed red being"
).split(" "));

const VOWEL = /[aeiouy]/;
/** One stretch of vowels counts as one syllable. */
const oneSyllable = (s: string): boolean => (s.match(/[aeiouy]+/g) ?? []).length === 1;
/** Ends consonant, one vowel, one consonant: such a one-syllable word doubles
 *  its last letter before -ing / -ed (plan → planning). */
const endsCvc = (s: string): boolean => /(^|[^aeiou])[aeiouy][^aeiouwxy]$/.test(s);

function basesOf(word: string): Set<string> {
    const bases = new Set<string>([word]);
    for (const b of IRREGULAR_BASE.get(word) ?? []) bases.add(b);
    if (word.length <= 3 || WHOLE_WORDS.has(word)) return bases;
    if (/ie[sd]$/.test(word)) bases.add(word.length > 4 ? word.slice(0, -3) + "y" : word.slice(0, -1));
    else if (word.endsWith("s") && !/(ss|us|is)$/.test(word)) {
        bases.add(word.slice(0, -1));
        if (/(s|x|z|ch|sh|o)es$/.test(word)) bases.add(word.slice(0, -2));
    }
    if (/^.ying$/.test(word)) bases.add(word[0] + "ie");
    if (word.endsWith("eed")) { if (word.length > 5) bases.add(word.slice(0, -1)); return bases; }
    const cut = word.endsWith("ing") ? 3 : word.endsWith("ed") && !word.endsWith("ied") ? 2 : 0;
    const rest = cut ? word.slice(0, -cut) : "";
    if (rest.length < 2 || !VOWEL.test(rest)) return bases;
    if (/([^aeiou])\1$/.test(rest)) {
        // doubled: planning → plan; double to begin with: calling → call
        if (rest.length > 3) bases.add(rest.slice(0, -1));
        if (/(ll|ss|zz|ff|dd|gg)$/.test(rest)) bases.add(rest);
    } else if (oneSyllable(rest) && endsCvc(rest)) bases.add(rest + "e");
    else { bases.add(rest); bases.add(rest + "e"); }
    return bases;
}

function inflect(base: string): string[] {
    const row = IRREGULAR_FORMS.get(base);
    return row ? [...row.slice(1), ...regular(base).filter((f) => f === base || !f.endsWith("ed"))] : regular(base);
}

function regular(base: string): string[] {
    const out = [base];
    if (/[^aeiou]y$/.test(base)) out.push(base.slice(0, -1) + "ies", base.slice(0, -1) + "ied", base + "ing");
    else if (base.endsWith("ie")) out.push(base + "s", base + "d", base.slice(0, -2) + "ying");
    else if (base.endsWith("e")) out.push(base + "s", base + "d", (/(ee|oe|ye)$/.test(base) ? base : base.slice(0, -1)) + "ing");
    else {
        out.push(base + (/(s|x|z|ch|sh)$/.test(base) ? "es" : "s"));
        if (base.endsWith("o")) out.push(base + "es");
        if (endsCvc(base)) out.push(base + base.at(-1)! + "ed", base + base.at(-1)! + "ing");
        // one syllable always doubles; longer words go either way (visited / controlled)
        if (!endsCvc(base) || !oneSyllable(base)) out.push(base + "ed", base + "ing");
    }
    return out;
}

/** The spellings of a lower-case English word, itself first. A short word or one
 *  with digits has only itself. */
export function wordForms(word: string): string[] {
    if (word.length < 3 || !/^[a-z]+$/.test(word)) return [word];
    const out = new Set<string>([word]);
    const bases = basesOf(word);
    // a shorter base was found: the word is a form itself and takes no more
    // endings, but an -ing word can be a noun (paintings)
    if (bases.size > 1) {
        bases.delete(word);
        if (word.endsWith("ing")) out.add(word + "s");
    }
    for (const base of bases) {
        if (base.length < 2) continue;
        if (WHOLE_WORDS.has(base)) { out.add(base); continue; }
        for (const form of inflect(base)) if (!WHOLE_WORDS.has(form)) out.add(form);
    }
    return [...out];
}
