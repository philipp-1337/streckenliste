import type {EventKind} from "./notificationRules";

export type EntrySummary = {
  wildart?: string;
  datum?: string;
  jaeger?: string;
  fachbegriff?: string;
  gewicht?: string;
  fallwild?: boolean;
  ablehnungsGrund?: string;
};

export type ChangedField = {label: string};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export const formatGermanDate = (isoDate: string | undefined): string => {
  if (!isoDate) return "ohne Datum";
  if (!ISO_DATE.test(isoDate)) return isoDate;
  const [year, month, day] = isoDate.split("-");
  return `${day}.${month}.${year}`;
};

// Only field labels are listed, never their values: a weight or revenue
// correction would otherwise put figures on the lock screen. This does not
// apply to the "created" notification below, which deliberately does show
// wildart/fachbegriff/gewicht so the push reads as a full, natural sentence.
const fieldList = (changedFields: ChangedField[]): string =>
  changedFields.map((field) => field.label).join(", ");

const firstName = (name: string): string => name.trim().split(/\s+/)[0] || name;

// Fachbegriffe kommen aus der festen Liste in src/data/wildarten.ts (kein
// Freitext), daher genügt eine Lookup-Tabelle statt Grammatik-Heuristik.
// Mehrteilige Begriffe (z.B. "Junger Hirsch") und schwache Nomen (z.B.
// "Waschbär" -> "Waschbären") sind als vollständige Akkusativ-Phrase
// hinterlegt, nicht nur als Artikel.
const ACCUSATIVE_PHRASES: Record<string, string> = {
  "Hirschkalb": "ein Hirschkalb",
  "Damhirschkalb": "ein Damhirschkalb",
  "Schmaltier": "ein Schmaltier",
  "Schmalspießer": "einen Schmalspießer",
  "Alttier": "ein Alttier",
  "Junger Hirsch": "einen jungen Hirsch",
  "Mittelalter Hirsch": "einen mittelalten Hirsch",
  "Alter Hirsch": "einen alten Hirsch",
  "Junger Damhirsch": "einen jungen Damhirsch",
  "Mittelalter Damhirsch": "einen mittelalten Damhirsch",
  "Alter Damhirsch": "einen alten Damhirsch",
  "Bockkitz": "ein Bockkitz",
  "Rickenkitz": "ein Rickenkitz",
  "Schmalreh": "ein Schmalreh",
  "Jährling": "einen Jährling",
  "Ricke": "eine Ricke",
  "Rehbock": "einen Rehbock",
  "Frischling": "einen Frischling",
  "Überläuferbache": "eine Überläuferbache",
  "Überläuferkeiler": "einen Überläuferkeiler",
  "Bache": "eine Bache",
  "Keiler": "einen Keiler",
  "Fuchs": "einen Fuchs",
  "Dachs": "einen Dachs",
  "Marder": "einen Marder",
  "Waschbär": "einen Waschbären",
  "Nutria": "eine Nutria",
  "Marderhund": "einen Marderhund",
};

// Fällt ein Fachbegriff nicht in die Tabelle (z.B. künftig neu angelegte
// Wildart), wird er ohne Artikel eingesetzt statt ein falsches Geschlecht zu
// raten. "hat ... Keiler erlegt" ist grammatikalisch unauffällig, "hat ...
// einen Ricke erlegt" wäre ein sichtbarer Fehler.
const accusativePhrase = (fachbegriff: string): string =>
  ACCUSATIVE_PHRASES[fachbegriff] ?? fachbegriff;

export const buildNotification = (
  kinds: EventKind[],
  entry: EntrySummary,
  actorName: string,
  changedFields: ChangedField[],
): {title: string; body: string} => {
  const subject = entry.wildart || "Eintrag";
  // "Sonstige" ist nur ein Sammel-Kategoriename ohne eigene Aussagekraft
  // (Fuchs, Waschbär, ... teilen sich diese Wildart) - überall wo sonst die
  // Wildart auftauchen würde, zeigen wir stattdessen den Fachbegriff.
  const isSonstige = entry.wildart === "Sonstige";
  const displaySubject = isSonstige ? (entry.fachbegriff || subject) : subject;
  const date = formatGermanDate(entry.datum);
  const has = (kind: EventKind) => kinds.includes(kind);

  if (has("rejected")) {
    const reason = entry.ablehnungsGrund ? ` — Grund: ${entry.ablehnungsGrund}` : "";
    return {
      title: "Eintrag abgelehnt",
      body: `${displaySubject} vom ${date}${reason}`,
    };
  }

  if (has("created")) {
    const jaegerVorname = firstName(entry.jaeger || actorName);
    const noun = entry.fachbegriff || displaySubject;
    const nounPhrase = entry.fachbegriff ? accusativePhrase(entry.fachbegriff) : noun;
    const details: string[] = [];
    if (!isSonstige && entry.wildart && entry.wildart !== noun) details.push(entry.wildart);
    if (entry.gewicht) details.push(`${entry.gewicht}kg`);
    const detailsPart = details.length > 0 ? ` (${details.join("; ")})` : "";
    const verb = entry.fallwild ? "als Fallwild gemeldet" : "erlegt";
    const parenthetical = has("awaiting_approval") ?
      "wartet auf Freigabe" :
      firstName(actorName);
    return {
      title: `Neuer Eintrag: ${displaySubject}`,
      body: `${jaegerVorname} hat am ${date} ${nounPhrase}${detailsPart} ${verb}. (${parenthetical})`,
    };
  }

  if (has("deleted")) {
    return {
      title: "Eintrag gelöscht",
      body: `${displaySubject} vom ${date} — gelöscht von ${actorName}`,
    };
  }

  if (has("status_change")) {
    return {
      title: "Eintrag aktualisiert",
      body: `${displaySubject} vom ${date} — geändert von ${actorName}`,
    };
  }

  const fields = fieldList(changedFields);
  return {
    title: "Eintrag geändert",
    body: `${displaySubject} vom ${date} — ${fields || `geändert von ${actorName}`}`,
  };
};
